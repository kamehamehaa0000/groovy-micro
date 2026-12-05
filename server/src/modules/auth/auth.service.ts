import { eq, sql } from 'drizzle-orm'
import { randomBytes, createHash } from 'crypto'
import type { FastifyInstance } from 'fastify'
import { db } from '../../db'
import {
  users,
  userSubscriptions,
  subscriptionPlans,
  outboxEvents,
  artistProfiles,
  type User,
} from '../../db/schema'
import { redis } from '../../index'
import {
  hashPassword,
  verifyPassword,
  runDummyPasswordCheck,
} from './auth.hasher'
import {
  ACCESS_TOKEN_TTL_SEC,
  REFRESH_TOKEN_TTL_SEC,
  generateTokenIdentifiers,
  type GoogleUserInfo,
} from './auth.utils'
import type {
  RegisterInput,
  LoginInput,
  AccessTokenPayload,
  RefreshTokenPayload,
  UserRole,
} from './auth.schemas'
import { MailService } from './mail.service'
import { cacheKeys, cacheManager } from '../../lib/cache'

const VERIFICATION_TOKEN_TTL_SEC = 24 * 60 * 60 // 24 hours
const VERIFICATION_COOLDOWN_SEC = 60 // 60 seconds
const PASSWORD_RESET_TOKEN_TTL_SEC = 60 * 60 // 1 hour
const PASSWORD_RESET_COOLDOWN_SEC = 60 // 60 seconds
const SELF_PROFILE_TTL_SEC = 300 // 5 minutes
const REFRESH_GRACE_PERIOD_MS = 30_000

const ROTATE_SESSION_LUA = `
local current = redis.call('GET', KEYS[1])
if not current then
  return {'MISSING', ''}
end
if current == 'active' then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', 120)
  redis.call('SET', KEYS[2], 'active', 'EX', tonumber(ARGV[2]))
  redis.call('SADD', KEYS[3], ARGV[3])
  redis.call('EXPIRE', KEYS[3], tonumber(ARGV[2]))
  return {'ROTATED', ''}
end
local ok, parsed = pcall(cjson.decode, current)
if not ok or type(parsed) ~= 'table' or parsed.status ~= 'rotated' or not parsed.rotatedAt then
  return {'REUSE', ''}
end
local nowMs = tonumber(ARGV[4])
local graceMs = tonumber(ARGV[5])
if (nowMs - tonumber(parsed.rotatedAt)) < graceMs and parsed.accessToken and parsed.refreshToken then
  return {'GRACE', current}
end
return {'REUSE', ''}
`

/**
 * Composite view of the authenticated user (GET /auth/me): identity, privacy and
 * locker preferences, subscription summary and artist pointer.
 */
export interface CurrentUserProfile {
  id: string
  email: string
  displayName: string
  avatarUrl: string | null
  country?: string | null
  state?: string | null
  city?: string | null
  preferredLanguages?: string[]
  role: UserRole
  isEmailVerified: boolean
  hasPassword: boolean
  isPrivateAccount: boolean
  listeningActivityPrivacy: string
  libraryPrivacy: string
  lockerIncludeInSearch: boolean
  lockerIncludeInHome: boolean
  lockerIncludeInRecentlyPlayed: boolean
  lockerLinkToGlobalArtists: boolean
  createdAt: Date
  subscription: {
    planId: string
    status: string
    currentPeriodEnd: Date | null
    cancelAtPeriodEnd: boolean
  } | null
  plan: {
    name: string
    features: unknown
  } | null
  artistProfile: {
    id: string
    stageName: string | null
    slug: string | null
    verified: boolean
  } | null
}

/** The Redis copy is JSON, so its two timestamps come back as ISO strings. */
type CachedCurrentUserProfile = Omit<
  CurrentUserProfile,
  'createdAt' | 'subscription'
> & {
  createdAt: string
  subscription:
    | (Omit<
        NonNullable<CurrentUserProfile['subscription']>,
        'currentPeriodEnd'
      > & {
        currentPeriodEnd: string | null
      })
    | null
}

export class AuthService {
  private fastify: FastifyInstance
  private mailService: MailService

  constructor(fastify: FastifyInstance) {
    this.fastify = fastify
    this.mailService = new MailService(fastify.log)
  }

  /**
   * Generates a cryptographically random 32-byte token,
   * stores its SHA-256 hash in Redis, and sets a 60-second cooldown.
   */
  private async generateAndStoreVerificationToken(
    userId: string,
  ): Promise<string> {
    const rawToken = randomBytes(32).toString('hex')
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')

    await redis.set(
      `email_verify:${tokenHash}`,
      userId,
      'EX',
      VERIFICATION_TOKEN_TTL_SEC,
    )

    await redis.set(
      `email_verify_cooldown:${userId}`,
      '1',
      'EX',
      VERIFICATION_COOLDOWN_SEC,
    )

    return rawToken
  }

  /**
   * Generates a cryptographically random 32-byte password reset token,
   * stores its SHA-256 hash in Redis, and sets a 60-second cooldown on the email.
   */
  private async generateAndStorePasswordResetToken(
    userId: string,
    email: string,
  ): Promise<string> {
    const rawToken = randomBytes(32).toString('hex')
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')

    await redis.set(
      `pwd_reset:${tokenHash}`,
      userId,
      'EX',
      PASSWORD_RESET_TOKEN_TTL_SEC,
    )

    await redis.set(
      `pwd_reset_cooldown:${email}`,
      '1',
      'EX',
      PASSWORD_RESET_COOLDOWN_SEC,
    )

    return rawToken
  }

  /**
   * Generates Access Token and Refresh Token pair, persisting session in Redis.
   */
  public async issueTokenPair(user: {
    id: string
    email: string
    role: UserRole
    tokenVersion: number
  }): Promise<{ accessToken: string; refreshToken: string }> {
    const { familyId, jti } = generateTokenIdentifiers()

    const accessPayload: AccessTokenPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
      tokenType: 'access',
    }

    const refreshPayload: RefreshTokenPayload = {
      sub: user.id,
      familyId,
      jti,
      tokenVersion: user.tokenVersion,
      tokenType: 'refresh',
    }

    const accessToken = this.fastify.jwt.sign(accessPayload, {
      expiresIn: ACCESS_TOKEN_TTL_SEC,
    })

    const refreshToken = this.fastify.jwt.sign(refreshPayload, {
      expiresIn: REFRESH_TOKEN_TTL_SEC,
    })

    // Store active session and register JTI in the family set (avoids KEYS on logout)
    const sessionKey = `session:${familyId}:${jti}`
    const familyKey = cacheKeys.auth.family(familyId)
    await Promise.all([
      redis.set(sessionKey, 'active', 'EX', REFRESH_TOKEN_TTL_SEC),
      redis.sadd(familyKey, jti),
      redis.expire(familyKey, REFRESH_TOKEN_TTL_SEC),
      redis.set(
        cacheKeys.auth.tokenVersion(user.id),
        user.tokenVersion.toString(),
        'EX',
        REFRESH_TOKEN_TTL_SEC,
      ),
      redis.del(cacheKeys.auth.suspended(user.id)),
    ])

    return { accessToken, refreshToken }
  }

  private async revokeFamilySessions(
    familyId: string,
    extraJti?: string,
  ): Promise<void> {
    const familyKey = cacheKeys.auth.family(familyId)
    const members = await redis.smembers(familyKey)
    const keysToDelete = new Set<string>([familyKey])
    for (const memberJti of members) {
      keysToDelete.add(`session:${familyId}:${memberJti}`)
    }
    if (extraJti) {
      keysToDelete.add(`session:${familyId}:${extraJti}`)
    }
    if (keysToDelete.size > 0) {
      await redis.del(...keysToDelete)
    }
  }

  /**
   * Register a new user with single ACID transaction:
   * 1. users row (isEmailVerified = false)
   * 2. user_subscriptions row (plan: 'free')
   * 3. outbox_events row (USER_REGISTERED)
   * Dispatches email verification link asynchronously without issuing auth tokens.
   */
  async register(input: RegisterInput) {
    // 1. Check if email exists
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, input.email))
      .limit(1)

    if (existing) {
      throw this.fastify.httpErrors.conflict('Email is already registered')
    }

    // 2. Hash password with Argon2id
    const passwordHash = await hashPassword(input.password)

    // 3. Single ACID transaction
    const newUser = await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({
          email: input.email,
          passwordHash,
          displayName: input.displayName,
          role: 'LISTENER',
          isEmailVerified: false,
          isActive: true,
          tokenVersion: 0,
        })
        .returning()

      await tx.insert(userSubscriptions).values({
        userId: user.id,
        planId: 'free',
        status: 'active',
      })

      await tx.insert(outboxEvents).values({
        aggregateType: 'USER',
        aggregateId: user.id,
        eventType: 'USER_REGISTERED',
        payload: {
          userId: user.id,
          email: user.email,
          displayName: user.displayName,
          registeredAt: new Date().toISOString(),
        },
      })

      return user
    })

    // 4. Generate email verification token & dispatch asynchronously
    const rawToken = await this.generateAndStoreVerificationToken(newUser.id)
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173'
    const verificationUrl = `${clientUrl}/verify-email?token=${rawToken}`

    this.mailService
      .sendVerificationEmail({
        to: newUser.email,
        displayName: newUser.displayName,
        verificationUrl,
      })
      .catch((err) => {
        this.fastify.log.error(
          { err: err.message, userId: newUser.id },
          'Failed to dispatch initial verification email',
        )
      })

    return {
      user: {
        id: newUser.id,
        email: newUser.email,
        displayName: newUser.displayName,
        role: newUser.role,
        avatarUrl: newUser.avatarUrl,
        isEmailVerified: false,
      },
      message:
        'Account created successfully. Please check your email to verify your account before logging in.',
    }
  }

  /**
   * Login with email and password with timing attack mitigation and verification guard.
   */
  async login(input: LoginInput) {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, input.email))
      .limit(1)

    // Timing attack defense: execute dummy hash verification if user not found
    if (!user) {
      await runDummyPasswordCheck()
      throw this.fastify.httpErrors.unauthorized('Invalid email or password')
    }

    if (!user.isActive) {
      throw this.fastify.httpErrors.forbidden('Account has been suspended')
    }

    if (!user.passwordHash) {
      // Account created via OAuth without local password
      await runDummyPasswordCheck()
      throw this.fastify.httpErrors.badRequest(
        'This account was created with Google OAuth. Please sign in with Google.',
      )
    }

    const isValid = await verifyPassword(input.password, user.passwordHash)
    if (!isValid) {
      throw this.fastify.httpErrors.unauthorized('Invalid email or password')
    }

    // Require email verification before logging in
    if (!user.isEmailVerified) {
      throw this.fastify.httpErrors.forbidden(
        'Please verify your email before logging in. Check your inbox for the verification link.',
      )
    }

    const tokens = await this.issueTokenPair({
      id: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
    })

    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        role: user.role,
        avatarUrl: user.avatarUrl,
        isEmailVerified: user.isEmailVerified,
      },
      ...tokens,
    }
  }

  /**
   * Refresh Token Rotation with automatic theft reuse detection.
   */
  async rotateRefreshToken(rawRefreshToken: string) {
    let payload: RefreshTokenPayload
    try {
      payload = this.fastify.jwt.verify<RefreshTokenPayload>(rawRefreshToken)
    } catch {
      throw this.fastify.httpErrors.unauthorized(
        'Invalid or expired refresh token',
      )
    }

    if (payload.tokenType !== 'refresh') {
      throw this.fastify.httpErrors.unauthorized('Invalid refresh token type')
    }

    const { sub: userId, familyId, jti, tokenVersion } = payload
    const sessionKey = `session:${familyId}:${jti}`

    // 1. Check Redis session presence before hitting PostgreSQL
    const preStatus = await redis.get(sessionKey)
    if (!preStatus) {
      throw this.fastify.httpErrors.unauthorized(
        'Refresh token expired or invalid. Please sign in again.',
      )
    }

    // 2. Verify user status and global tokenVersion
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)

    if (!user || !user.isActive) {
      if (user && !user.isActive) {
        await redis.set(cacheKeys.auth.suspended(userId), '1', 'EX', 300)
      }
      throw this.fastify.httpErrors.unauthorized(
        'User account is inactive or not found',
      )
    }

    if (user.tokenVersion !== tokenVersion) {
      throw this.fastify.httpErrors.unauthorized(
        'Session has been revoked. Please sign in again.',
      )
    }

    // 3. Prepare candidate rotated tokens and perform atomic CAS rotation in Redis
    const { jti: newJti } = generateTokenIdentifiers()

    const accessPayload: AccessTokenPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion,
      tokenType: 'access',
    }

    const newRefreshPayload: RefreshTokenPayload = {
      sub: user.id,
      familyId,
      jti: newJti,
      tokenVersion: user.tokenVersion,
      tokenType: 'refresh',
    }

    const newAccessToken = this.fastify.jwt.sign(accessPayload, {
      expiresIn: ACCESS_TOKEN_TTL_SEC,
    })

    const newRefreshToken = this.fastify.jwt.sign(newRefreshPayload, {
      expiresIn: REFRESH_TOKEN_TTL_SEC,
    })

    const rotatedRecord = JSON.stringify({
      status: 'rotated',
      rotatedAt: Date.now(),
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    })

    const luaResult = (await redis.eval(
      ROTATE_SESSION_LUA,
      3,
      sessionKey,
      `session:${familyId}:${newJti}`,
      cacheKeys.auth.family(familyId),
      rotatedRecord,
      REFRESH_TOKEN_TTL_SEC.toString(),
      newJti,
      Date.now().toString(),
      REFRESH_GRACE_PERIOD_MS.toString(),
    )) as [string, string]

    const outcome = luaResult?.[0]

    if (outcome === 'ROTATED') {
      return {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
      }
    }

    if (outcome === 'GRACE') {
      const parsed = JSON.parse(luaResult[1]) as {
        accessToken: string
        refreshToken: string
      }
      this.fastify.log.info(
        { userId: user.id, familyId, jti },
        'Refresh token presented within concurrency grace window. Returning rotated token pair.',
      )
      return {
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken,
      }
    }

    if (outcome === 'MISSING') {
      throw this.fastify.httpErrors.unauthorized(
        'Refresh token expired or invalid. Please sign in again.',
      )
    }

    // Reuse Detection / Theft Alert!
    const [updated] = await db
      .update(users)
      .set({
        tokenVersion: sql`${users.tokenVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id))
      .returning({ tokenVersion: users.tokenVersion })

    await Promise.all([
      redis.set(
        cacheKeys.auth.tokenVersion(user.id),
        updated.tokenVersion.toString(),
        'EX',
        REFRESH_TOKEN_TTL_SEC,
      ),
      this.revokeFamilySessions(familyId, jti),
    ])

    this.fastify.log.warn(
      { userId: user.id, familyId, jti },
      '🚨 SECURITY ALERT: Refresh token reuse detected outside grace window! All user sessions revoked.',
    )

    throw this.fastify.httpErrors.unauthorized(
      'Security Alert: Compromised session detected. All sessions have been logged out.',
    )
  }

  /**
   * Log out single session.
   */
  async logout(rawRefreshToken?: string) {
    if (!rawRefreshToken) return

    try {
      const payload =
        this.fastify.jwt.verify<RefreshTokenPayload>(rawRefreshToken)
      if (payload.tokenType !== 'refresh') return
      await this.revokeFamilySessions(payload.familyId, payload.jti)
    } catch {
      // If token is invalid or expired, no session cleanup needed
    }
  }

  /**
   * Revoke all sessions for a user (e.g. password reset or manual logout all).
   */
  async revokeAllUserSessions(userId: string) {
    const [updated] = await db
      .update(users)
      .set({
        tokenVersion: sql`${users.tokenVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning({ tokenVersion: users.tokenVersion })

    if (!updated) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    await redis.set(
      cacheKeys.auth.tokenVersion(userId),
      updated.tokenVersion.toString(),
      'EX',
      REFRESH_TOKEN_TTL_SEC,
    )
  }

  /**
   * Validates an email verification token, marks user verified, and issues auth tokens.
   */
  async verifyEmail(rawToken: string) {
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')
    const redisKey = `email_verify:${tokenHash}`
    const userId = await redis.getdel(redisKey)

    if (!userId) {
      throw this.fastify.httpErrors.badRequest(
        'Verification link has expired or is invalid. Please request a new verification email.',
      )
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)

    if (!user) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    if (!user.isActive) {
      await redis.set(cacheKeys.auth.suspended(userId), '1', 'EX', 300)
      throw this.fastify.httpErrors.forbidden('Account has been suspended')
    }

    // Mark user as email-verified
    const [updatedUser] = await db
      .update(users)
      .set({
        isEmailVerified: true,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning()

    await redis.del(`email_verify_cooldown:${userId}`)

    // The composite profile reports isEmailVerified
    await cacheManager.invalidateSelfProfile(userId)

    // Issue initial token pair so user is automatically logged in upon verification
    const tokens = await this.issueTokenPair({
      id: updatedUser.id,
      email: updatedUser.email,
      role: updatedUser.role,
      tokenVersion: updatedUser.tokenVersion,
    })

    return {
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        displayName: updatedUser.displayName,
        role: updatedUser.role,
        avatarUrl: updatedUser.avatarUrl,
        isEmailVerified: true,
      },
      ...tokens,
    }
  }

  /**
   * Resends verification email for unverified user accounts (public endpoint).
   * Defends against user enumeration and rate-limits via 60-second Redis cooldown.
   */
  async resendVerification(email: string) {
    const normalizedEmail = email.toLowerCase().trim()

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1)

    // Email enumeration protection: return uniform response when account is missing,
    // already verified, or suspended
    if (!user || user.isEmailVerified || !user.isActive) {
      await runDummyPasswordCheck()
      return {
        success: true,
        message:
          'If an unverified account exists with that email, a verification link has been sent.',
      }
    }

    // Check cooldown
    const isCooldownActive = await redis.get(`email_verify_cooldown:${user.id}`)
    if (isCooldownActive) {
      throw this.fastify.httpErrors.tooManyRequests(
        'Please wait 60 seconds before requesting another verification email.',
      )
    }

    const rawToken = await this.generateAndStoreVerificationToken(user.id)
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173'
    const verificationUrl = `${clientUrl}/verify-email?token=${rawToken}`

    this.mailService
      .sendVerificationEmail({
        to: user.email,
        displayName: user.displayName,
        verificationUrl,
      })
      .catch((err: any) => {
        this.fastify.log.error(
          { err: err.message, userId: user.id },
          'MailService failed during resendVerification',
        )
      })

    return {
      success: true,
      message:
        'If an unverified account exists with that email, a verification link has been sent.',
    }
  }

  /**
   * Dispatches a password reset link to the user's email.
   * Defends against email enumeration by returning a uniform success message,
   * and rate-limits via a 60-second Redis cooldown on the email address.
   */
  async forgotPassword(email: string) {
    const normalizedEmail = email.toLowerCase().trim()

    // Check cooldown on email
    const isCooldownActive = await redis.get(
      `pwd_reset_cooldown:${normalizedEmail}`,
    )
    if (isCooldownActive) {
      throw this.fastify.httpErrors.tooManyRequests(
        'Please wait 60 seconds before requesting another password reset email.',
      )
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1)

    // Uniform response if user doesn't exist or is suspended (prevents user enumeration)
    if (!user || !user.isActive) {
      // Set cooldown anyway to prevent spam / timing enumeration
      await redis.set(
        `pwd_reset_cooldown:${normalizedEmail}`,
        '1',
        'EX',
        PASSWORD_RESET_COOLDOWN_SEC,
      )
      // Run dummy password check for timing attack equalization
      await runDummyPasswordCheck()

      return {
        success: true,
        message:
          'If an account with that email exists, password reset instructions have been sent.',
      }
    }

    const rawToken = await this.generateAndStorePasswordResetToken(
      user.id,
      normalizedEmail,
    )
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173'
    const resetUrl = `${clientUrl}/reset-password?token=${rawToken}`

    this.mailService
      .sendPasswordResetEmail({
        to: user.email,
        displayName: user.displayName,
        resetUrl,
      })
      .catch((err: any) => {
        this.fastify.log.error(
          { err: err.message, userId: user.id },
          'MailService failed during forgotPassword',
        )
      })

    return {
      success: true,
      message:
        'If an account with that email exists, password reset instructions have been sent.',
    }
  }

  /**
   * Resets password using a validated cryptographic token.
   * Updates password hash with Argon2id, revokes all active sessions via tokenVersion++,
   * invalidates the token in Redis, and emits a transactional outbox event.
   */
  async resetPassword(rawToken: string, newPassword: string) {
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')
    const redisKey = `pwd_reset:${tokenHash}`
    const userId = await redis.getdel(redisKey)

    if (!userId) {
      throw this.fastify.httpErrors.badRequest(
        'Password reset link has expired or is invalid. Please request a new one.',
      )
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)

    if (!user) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    if (!user.isActive) {
      await redis.set(cacheKeys.auth.suspended(userId), '1', 'EX', 300)
      throw this.fastify.httpErrors.forbidden('Account has been suspended')
    }

    const newPasswordHash = await hashPassword(newPassword)

    const nextTokenVersion = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(users)
        .set({
          passwordHash: newPasswordHash,
          tokenVersion: sql`${users.tokenVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning({ tokenVersion: users.tokenVersion })

      await tx.insert(outboxEvents).values({
        aggregateType: 'USER',
        aggregateId: user.id,
        eventType: 'USER_PASSWORD_RESET',
        payload: {
          userId: user.id,
          email: user.email,
        },
      })

      return updated.tokenVersion
    })

    // Revoke cached session / update tokenVersion in Redis
    await redis.set(
      cacheKeys.auth.tokenVersion(userId),
      nextTokenVersion.toString(),
      'EX',
      REFRESH_TOKEN_TTL_SEC,
    )

    await redis.del(
      `pwd_reset_cooldown:${user.email}`,
      cacheKeys.profile.self(userId),
    )

    return {
      success: true,
      message:
        'Your password has been successfully reset. You can now log in with your new password.',
    }
  }

  /**
   * Google OAuth login & automatic account linking.
   */
  async handleGoogleUser(info: GoogleUserInfo) {
    if (!info.emailVerified) {
      throw this.fastify.httpErrors.unauthorized(
        'Google account email is not verified',
      )
    }
    // 1. Search by permanent googleId
    let [user] = await db
      .select()
      .from(users)
      .where(eq(users.googleId, info.sub))
      .limit(1)

    if (user) {
      if (!user.isActive) {
        throw this.fastify.httpErrors.forbidden('Account has been suspended')
      }

      const tokens = await this.issueTokenPair({
        id: user.id,
        email: user.email,
        role: user.role,
        tokenVersion: user.tokenVersion,
      })

      return {
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          role: user.role,
          avatarUrl: user.avatarUrl,
          isEmailVerified: user.isEmailVerified,
        },
        ...tokens,
      }
    }

    // 2. Account linking via email match
    const [existingByEmail] = await db
      .select()
      .from(users)
      .where(eq(users.email, info.email.toLowerCase()))
      .limit(1)

    if (existingByEmail) {
      if (!existingByEmail.isActive) {
        throw this.fastify.httpErrors.forbidden('Account has been suspended')
      }

      // Link googleId to existing account and verify email
      const [updated] = await db
        .update(users)
        .set({
          googleId: info.sub,
          isEmailVerified: true,
          avatarUrl: existingByEmail.avatarUrl || info.picture,
          updatedAt: new Date(),
        })
        .where(eq(users.id, existingByEmail.id))
        .returning()

      // Linking an account verifies the email and may adopt the Google avatar
      await cacheManager.invalidateSelfProfile(existingByEmail.id)

      const tokens = await this.issueTokenPair({
        id: updated.id,
        email: updated.email,
        role: updated.role,
        tokenVersion: updated.tokenVersion,
      })

      return {
        user: {
          id: updated.id,
          email: updated.email,
          displayName: updated.displayName,
          role: updated.role,
          avatarUrl: updated.avatarUrl,
          isEmailVerified: updated.isEmailVerified,
        },
        ...tokens,
      }
    }

    // 3. Provision brand-new user via OAuth
    const newUser = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(users)
        .values({
          email: info.email.toLowerCase(),
          displayName: info.name,
          googleId: info.sub,
          avatarUrl: info.picture,
          role: 'LISTENER',
          isEmailVerified: true,
          isActive: true,
          tokenVersion: 0,
        })
        .returning()

      await tx.insert(userSubscriptions).values({
        userId: created.id,
        planId: 'free',
        status: 'active',
      })

      await tx.insert(outboxEvents).values({
        aggregateType: 'USER',
        aggregateId: created.id,
        eventType: 'USER_REGISTERED',
        payload: {
          userId: created.id,
          email: created.email,
          displayName: created.displayName,
          provider: 'google',
          registeredAt: new Date().toISOString(),
        },
      })

      return created
    })

    const tokens = await this.issueTokenPair({
      id: newUser.id,
      email: newUser.email,
      role: newUser.role,
      tokenVersion: newUser.tokenVersion,
    })

    return {
      user: {
        id: newUser.id,
        email: newUser.email,
        displayName: newUser.displayName,
        role: newUser.role,
        avatarUrl: newUser.avatarUrl,
        isEmailVerified: newUser.isEmailVerified,
      },
      ...tokens,
    }
  }

  /**
   * Retrieves current authenticated user with subscription details.
   *
   * Cached per user. The payload only changes when the user's own identity,
   * preferences, subscription or artist pointer change, and every one of those
   * writes invalidates the key (see the invalidateSelfProfile call sites), so the
   * TTL is a backstop rather than the freshness mechanism.
   */
  async getCurrentUserProfile(userId: string): Promise<CurrentUserProfile> {
    const cacheKey = cacheKeys.profile.self(userId)
    const cached = await cacheManager.get<CachedCurrentUserProfile>(cacheKey)

    if (cached && typeof cached.hasPassword === 'boolean') {
      // Rehydrate the two timestamps so callers see one shape on hit or miss.
      return {
        ...cached,
        createdAt: new Date(cached.createdAt),
        subscription: cached.subscription
          ? {
              ...cached.subscription,
              currentPeriodEnd: cached.subscription.currentPeriodEnd
                ? new Date(cached.subscription.currentPeriodEnd)
                : null,
            }
          : null,
      }
    }

    const profile = await this.fetchCurrentUserProfile(userId)
    await cacheManager.set(cacheKey, profile, SELF_PROFILE_TTL_SEC)
    return profile
  }

  /**
   * Reads the composite profile straight from PostgreSQL (cache miss path).
   */
  private async fetchCurrentUserProfile(
    userId: string,
  ): Promise<CurrentUserProfile> {
    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        country: users.country,
        state: users.state,
        city: users.city,
        preferredLanguages: users.preferredLanguages,
        role: users.role,
        passwordHash: users.passwordHash,
        isEmailVerified: users.isEmailVerified,
        isPrivateAccount: users.isPrivateAccount,
        listeningActivityPrivacy: users.listeningActivityPrivacy,
        libraryPrivacy: users.libraryPrivacy,
        lockerIncludeInSearch: users.lockerIncludeInSearch,
        lockerIncludeInHome: users.lockerIncludeInHome,
        lockerIncludeInRecentlyPlayed: users.lockerIncludeInRecentlyPlayed,
        lockerLinkToGlobalArtists: users.lockerLinkToGlobalArtists,
        createdAt: users.createdAt,
        artistProfileId: artistProfiles.id,
        artistStageName: artistProfiles.stageName,
        artistSlug: artistProfiles.slug,
        artistVerified: artistProfiles.verified,
        subscription: {
          planId: userSubscriptions.planId,
          status: userSubscriptions.status,
          currentPeriodEnd: userSubscriptions.currentPeriodEnd,
          cancelAtPeriodEnd: userSubscriptions.cancelAtPeriodEnd,
        },
        plan: {
          name: subscriptionPlans.name,
          features: subscriptionPlans.features,
        },
      })
      .from(users)
      .leftJoin(artistProfiles, eq(artistProfiles.userId, users.id))
      .leftJoin(userSubscriptions, eq(userSubscriptions.userId, users.id))
      .leftJoin(
        subscriptionPlans,
        eq(subscriptionPlans.id, userSubscriptions.planId),
      )
      .where(eq(users.id, userId))
      .limit(1)

    if (!user) {
      throw this.fastify.httpErrors.notFound('User not found')
    }

    // A user who owns an artist profile is an artist, whatever a lagging role column
    // says. Reporting the effective role keeps this endpoint a pure read: the column
    // is maintained by createArtistProfile (transactionally) and the backfill script,
    // and authorization resolves the profile directly (see resolveUserRole), so no
    // GET needs to repair it as a side effect.
    const effectiveRole =
      user.artistProfileId && user.role === 'LISTENER' ? 'ARTIST' : user.role

    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      country: user.country ?? null,
      state: user.state ?? null,
      city: user.city ?? null,
      preferredLanguages: user.preferredLanguages ?? [],
      role: effectiveRole,
      isEmailVerified: user.isEmailVerified,
      hasPassword: Boolean(user.passwordHash),
      isPrivateAccount: user.isPrivateAccount,
      listeningActivityPrivacy: user.listeningActivityPrivacy,
      libraryPrivacy: user.libraryPrivacy,
      lockerIncludeInSearch: user.lockerIncludeInSearch,
      lockerIncludeInHome: user.lockerIncludeInHome,
      lockerIncludeInRecentlyPlayed: user.lockerIncludeInRecentlyPlayed,
      lockerLinkToGlobalArtists: user.lockerLinkToGlobalArtists,
      createdAt: user.createdAt,
      subscription: user.subscription,
      plan: user.plan,
      artistProfile: user.artistProfileId
        ? {
            id: user.artistProfileId,
            stageName: user.artistStageName,
            slug: user.artistSlug,
            verified: user.artistVerified ?? false,
          }
        : null,
    }
  }
}
