import Fastify from 'fastify'
import cors from '@fastify/cors'
import cookie from '@fastify/cookie'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import dotenv from 'dotenv'
import sensible from '@fastify/sensible'
import Redis from 'ioredis'
import { client as pgClient } from './db'
import { seedDefaultPlans } from './db/seed'
import { authRoutes } from './modules/auth'
import { usersRoutes } from './modules/users'
import { storageRoutes } from './modules/storage'
import { artistsRoutes, adminArtistsRoutes } from './modules/artists'
import {
  albumsRoutes,
  songsRoutes,
  studioCatalogRoutes,
} from './modules/catalog'
import {
  initReleaseWorker,
  closeReleaseQueue,
} from './modules/catalog/catalog.queue'
import { startOutboxRelay, stopOutboxRelay } from './lib/queue/outbox.relay'
import { closeTranscodeQueue } from './lib/queue/transcode.queue'
import {
  initTranscodeEventsSubscriber,
  closeTranscodeEventsSubscriber,
} from './lib/queue/transcode.events'
import { closeSsePubSubHub } from './lib/sse/pubsub-hub'
import {
  subscriptionsRoutes,
  adminSubscriptionsRoutes,
} from './modules/subscriptions'
import { playlistsRoutes } from './modules/playlists'
import { commentsRoutes } from './modules/comments'
import { libraryRoutes } from './modules/library'
import {
  playerRoutes,
  playerService,
  startPlayCountFlushTimer,
  stopPlayCountFlushTimer,
} from './modules/player'
import { socialRoutes } from './modules/social'
import { searchRoutes } from './modules/search'
import { notificationRoutes } from './modules/notifications'
import { recommendationRoutes } from './modules/recommendations'
import { internalRoutes } from './modules/internal'

dotenv.config()

const isProduction = process.env.NODE_ENV === 'production'
const port = parseInt(process.env.PORT || '4000', 10)
const host = '0.0.0.0'

const DEV_JWT_FALLBACK = 'jwt_secret_at_least_32_characters_long'
const DEV_COOKIE_FALLBACK = 'cookie_secret_at_least_32_characters_long'

if (isProduction) {
  const jwtSecret = process.env.JWT_SECRET
  const cookieSecret = process.env.COOKIE_SECRET
  if (!jwtSecret || jwtSecret === DEV_JWT_FALLBACK || jwtSecret.length < 32) {
    throw new Error('CRITICAL: JWT_SECRET must be set (>= 32 chars, non-default) in production')
  }
  if (!cookieSecret || cookieSecret === DEV_COOKIE_FALLBACK || cookieSecret.length < 32) {
    throw new Error('CRITICAL: COOKIE_SECRET must be set (>= 32 chars, non-default) in production')
  }
}

// Initialize Fastify with structured logger
export const app = Fastify({
  trustProxy: true,
  logger: isProduction
    ? true
    : {
        transport: {
          target: 'pino-pretty',
          options: {
            translateTime: 'HH:MM:ss Z',
            ignore: 'pid,hostname',
          },
        },
      },
})

// Initialize Redis client
import { redis } from './db/redis'
export { redis }

export async function bootstrap(
  options: { listen?: boolean } = { listen: true },
) {
  const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)

  // 1. Plugins
  await app.register(cors, {
    origin: allowedOrigins.length > 0 ? allowedOrigins : ['http://localhost:5173'],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })

  await app.register(cookie, {
    secret: process.env.COOKIE_SECRET || DEV_COOKIE_FALLBACK,
    parseOptions: {},
  })

  await app.register(jwt, {
    secret: process.env.JWT_SECRET || DEV_JWT_FALLBACK,
    cookie: {
      cookieName: 'access_token',
      signed: false,
    },
  })

  await app.register(rateLimit, {
    max: process.env.NODE_ENV === 'test' ? 10000 : 1000,
    timeWindow: '1 minute',
    allowList: isProduction ? undefined : ['127.0.0.1', '::1'],
    redis: redis,
  })

  await app.register(sensible)

  // 2. Register Modular Monolith API Domains
  await app.register(authRoutes, { prefix: '/api/v1/auth' })
  await app.register(usersRoutes, { prefix: '/api/v1/users' })
  await app.register(storageRoutes, { prefix: '/api/v1/storage' })
  await app.register(artistsRoutes, { prefix: '/api/v1/artists' })
  await app.register(adminArtistsRoutes, { prefix: '/api/v1/admin/artists' })
  await app.register(albumsRoutes, { prefix: '/api/v1/albums' })
  await app.register(songsRoutes, { prefix: '/api/v1/songs' })
  await app.register(studioCatalogRoutes, { prefix: '/api/v1/studio' })
  await app.register(subscriptionsRoutes, { prefix: '/api/v1/subscriptions' })
  await app.register(adminSubscriptionsRoutes, {
    prefix: '/api/v1/admin/subscriptions',
  })
  await app.register(playlistsRoutes, { prefix: '/api/v1/playlists' })
  await app.register(commentsRoutes, { prefix: '/api/v1/comments' })
  await app.register(libraryRoutes, { prefix: '/api/v1/library' })
  await app.register(playerRoutes, { prefix: '/api/v1/player' })
  await app.register(socialRoutes, { prefix: '/api/v1/social' })
  await app.register(searchRoutes, { prefix: '/api/v1/search' })
  await app.register(notificationRoutes, { prefix: '/api/v1/notifications' })
  await app.register(recommendationRoutes, { prefix: '/api/v1/recommendations' })
  await app.register(internalRoutes, { prefix: '/api/v1/internal' })

  // 3. Health & Diagnostic Check
  app.get('/healthz', async (req, reply) => {
    let dbStatus = 'unknown'
    let redisStatus = 'unknown'

    try {
      await pgClient`SELECT 1`
      dbStatus = 'healthy'
    } catch (err: any) {
      dbStatus = `unhealthy: ${err.message}`
    }

    try {
      const pong = await redis.ping()
      redisStatus = pong === 'PONG' ? 'healthy' : 'unhealthy'
    } catch (err: any) {
      redisStatus = `unhealthy: ${err.message}`
    }

    const isHealthy = dbStatus === 'healthy' && redisStatus === 'healthy'
    const statusCode = isHealthy ? 200 : 503

    return reply.status(statusCode).send({
      status: isHealthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      services: {
        database: dbStatus,
        redis: redisStatus,
      },
    })
  })

  // 4. API Root
  app.get('/api/v1', async () => {
    return {
      name: 'Groovy Modular Monolith API',
      version: '2.0.0',
      runtime: 'Bun',
      timestamp: new Date().toISOString(),
    }
  })

  // Seed default subscription plans and feature definitions if not present
  try {
    await seedDefaultPlans()
    app.log.info('✅ Default subscription plans verified')
  } catch (err: any) {
    app.log.warn(`⚠️ Failed to verify/seed default subscription plans: ${err.message}`)
  }

  // Connect to Redis in background
  try {
    await redis.connect()
    app.log.info('✅ Redis connected successfully')
    initReleaseWorker()
    app.log.info('✅ BullMQ Release Worker initialized')
    await initTranscodeEventsSubscriber()
    app.log.info('✅ Transcode cache-invalidation subscriber initialized')
    startOutboxRelay(10000)
    app.log.info('✅ Outbox Relay background poller initialized')
    startPlayCountFlushTimer(30000)
    app.log.info(
      '✅ Player Play Count Flush background timer initialized (30s interval)',
    )
  } catch (err: any) {
    app.log.warn(`⚠️ Redis connection deferred or failed: ${err.message}`)
  }

  app.addHook('onClose', async () => {
    stopOutboxRelay()
    stopPlayCountFlushTimer()
    await closeTranscodeEventsSubscriber()
    await closeSsePubSubHub()
  })

  // 5. Start Server (if listen enabled)
  if (options.listen !== false) {
    try {
      await app.listen({ port, host })
      app.log.info(`🚀 Groovy Server running at http://${host}:${port}`)
    } catch (err) {
      app.log.error(err)
      process.exit(1)
    }
  } else {
    await app.ready()
  }
}

// Graceful shutdown handling
const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
for (const signal of signals) {
  process.on(signal, async () => {
    app.log.info(`🔄 ${signal} received. Shutting down gracefully...`)
    try {
      stopOutboxRelay()
      stopPlayCountFlushTimer()
      await playerService.flushPlayCountsToDatabase().catch((err) => {
        app.log.warn(
          err,
          'Failed to flush play counts during graceful shutdown',
        )
      })
      await app.close()
      await closeReleaseQueue()
      await closeTranscodeEventsSubscriber()
      await closeSsePubSubHub()
      await closeTranscodeQueue()
      await redis.quit()
      await pgClient.end()
      app.log.info('👋 Server shut down completed.')
      process.exit(0)
    } catch (err) {
      app.log.error(err, 'Error during graceful shutdown')
      process.exit(1)
    }
  })
}

// Run bootstrap only if executed directly
if (
  import.meta.main ||
  (process.argv[1] &&
    (process.argv[1].endsWith('index.ts') ||
      process.argv[1].endsWith('index.js')))
) {
  bootstrap()
}
