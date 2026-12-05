export type UserRole = "LISTENER" | "ARTIST" | "ADMIN";

export interface UserSubscription {
  planId: string;
  status: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
}

export interface SubscriptionFeatures {
  max_bitrate_kbps: number;
  lossless: boolean;
  ad_free: boolean;
  can_host_jam: boolean;
  max_jam_participants: number;
  [key: string]: any;
}

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  preferredLanguages?: string[];
  role: UserRole;
  isEmailVerified: boolean;
  hasPassword?: boolean;
  isPrivateAccount?: boolean;
  listeningActivityPrivacy?: "FRIENDS_ONLY" | "FOLLOWERS" | "OFF";
  libraryPrivacy?: "PUBLIC" | "FOLLOWERS_ONLY" | "PRIVATE";
  lockerIncludeInSearch?: boolean;
  lockerIncludeInHome?: boolean;
  lockerIncludeInRecentlyPlayed?: boolean;
  lockerLinkToGlobalArtists?: boolean;
  createdAt: string;
  subscription: UserSubscription;
  plan: {
    name: string;
    features: SubscriptionFeatures;
  };
  artistProfile?: {
    id: string;
    stageName: string;
    slug: string;
    verified?: boolean;
  } | null;
}

export interface AuthSuccessResponse {
  user: {
    id: string;
    email: string;
    displayName: string;
    role: UserRole;
    avatarUrl: string | null;
    isEmailVerified: boolean;
  };
  accessToken: string;
}
