import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  integer,
  timestamp,
  jsonb,
  primaryKey,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./users";
import { albums } from "./catalog";
import { catalogScopeEnum } from "./enums";

export const artistProfiles = pgTable(
  "artist_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "cascade" }),
    scope: catalogScopeEnum("scope").notNull().default("GLOBAL"),
    stageName: varchar("stage_name", { length: 150 }).notNull(),
    slug: varchar("slug", { length: 160 }).notNull().unique(),
    bio: text("bio"),
    bannerUrl: text("banner_url"),
    avatarUrl: text("avatar_url"),
    country: varchar("country", { length: 100 }),
    state: varchar("state", { length: 100 }),
    city: varchar("city", { length: 100 }),
    verified: boolean("verified").notNull().default(false),
    verificationStatus: varchar("verification_status", { length: 20 })
      .notNull()
      .default("NONE"), // 'NONE' | 'PENDING' | 'VERIFIED' | 'REJECTED'
    verificationDetails: jsonb("verification_details").default({}),
    rejectionReason: text("rejection_reason"),
    monthlyListeners: integer("monthly_listeners").notNull().default(0),
    socialLinks: jsonb("social_links").default({}),
    pinnedReleaseId: uuid("pinned_release_id").references((): any => albums.id, {
      onDelete: "set null",
    }),
    pinnedComment: text("pinned_comment"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_artists_stage_name").on(table.stageName),
    index("idx_artists_verification_status").on(table.verificationStatus),
    index("idx_artists_scope_owner").on(table.scope, table.ownerUserId),
    uniqueIndex("idx_artists_user_id_unique")
      .on(table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
  ]
);

export const artistFollowers = pgTable(
  "artist_followers",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    artistId: uuid("artist_id")
      .notNull()
      .references(() => artistProfiles.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.artistId] }),
    index("idx_artist_followers_artist").on(table.artistId),
  ]
);

export type ArtistProfile = typeof artistProfiles.$inferSelect;
export type NewArtistProfile = typeof artistProfiles.$inferInsert;
export type ArtistFollower = typeof artistFollowers.$inferSelect;
