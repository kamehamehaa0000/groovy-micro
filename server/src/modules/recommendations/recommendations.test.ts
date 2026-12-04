import { inArray } from "drizzle-orm";
import { app, bootstrap, redis } from "../../index";
import { client as pgClient, db } from "../../db";
import {
  albums,
  artistProfiles,
  listeningHistory,
  playlistSongs,
  playlists,
  songLikes,
  songs,
  userLibraryPlaylists,
  users,
} from "../../db/schema";
import { AuthService } from "../auth/auth.service";
import { RecommendationsService } from "./recommendations.service";
import { cacheManager } from "../../lib/cache";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

async function runRecommendationsTests() {
  console.log("🎯 Running Recommendations Visibility, Privacy & Caching Tests...\n");

  await bootstrap({ listen: false });
  const authService = new AuthService(app);
  const recsService = new RecommendationsService();
  const ts = Date.now();

  const createdUserIds: string[] = [];
  const createdArtistIds: string[] = [];
  const createdAlbumIds: string[] = [];
  const createdSongIds: string[] = [];
  const createdPlaylistIds: string[] = [];

  try {
    const createUser = async (name: string, lockerIncludeInHome = false) => {
      const email = `rec_${name.toLowerCase().replace(/[^a-z0-9]/g, "_")}_${ts}_${Math.random().toString(36).slice(2, 6)}@groovy.test`;
      const [u] = await db
        .insert(users)
        .values({
          email,
          displayName: name,
          role: "LISTENER",
          isEmailVerified: true,
          lockerIncludeInHome,
        })
        .returning();
      createdUserIds.push(u.id);
      const tokens = await authService.issueTokenPair({
        id: u.id,
        email: u.email,
        role: u.role,
        tokenVersion: u.tokenVersion,
      });
      return { user: u, token: tokens.accessToken };
    };

    const alice = await createUser("Alice Global", false);
    const bob = await createUser("Bob Curator", false);
    const aliceMixed = await createUser("Alice Mixed", true);

    const [globalArtist] = await db
      .insert(artistProfiles)
      .values({
        stageName: `RecArtistGlobal_${ts}`,
        slug: `rec-artist-global-${ts}`,
        scope: "GLOBAL",
        verified: true,
        monthlyListeners: 50000,
      })
      .returning();
    createdArtistIds.push(globalArtist.id);

    const [personalArtist] = await db
      .insert(artistProfiles)
      .values({
        stageName: `RecArtistPersonal_${ts}`,
        slug: `rec-artist-personal-${ts}`,
        scope: "PERSONAL",
        ownerUserId: alice.user.id,
      })
      .returning();
    createdArtistIds.push(personalArtist.id);

    const secretGenre = `RecSecretGenre_${ts}`;
    const publicGenre = `RecPublicGenre_${ts}`;
    const personalGenre = `RecPersonalGenre_${ts}`;

    const [pubAlbum, privAlbum, draftAlbum, unlistedAlbum, schedAlbum, personalAlbum] =
      await db
        .insert(albums)
        .values([
          {
            artistId: globalArtist.id,
            title: `Rec Pub Album ${ts}`,
            slug: `rec-pub-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "PUBLISHED",
            visibility: "PUBLIC",
            primaryGenre: publicGenre,
            publishedAt: new Date(),
          },
          {
            artistId: globalArtist.id,
            title: `Rec Priv Album ${ts}`,
            slug: `rec-priv-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "PUBLISHED",
            visibility: "PRIVATE",
            primaryGenre: secretGenre,
          },
          {
            artistId: globalArtist.id,
            title: `Rec Draft Album ${ts}`,
            slug: `rec-draft-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "DRAFT",
            visibility: "PUBLIC",
            primaryGenre: secretGenre,
          },
          {
            artistId: globalArtist.id,
            title: `Rec Unlisted Album ${ts}`,
            slug: `rec-unlisted-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "PUBLISHED",
            visibility: "UNLISTED",
            shareToken: `rec_tok_${ts}`,
            primaryGenre: secretGenre,
          },
          {
            artistId: globalArtist.id,
            title: `Rec Sched Album ${ts}`,
            slug: `rec-sched-album-${ts}`,
            releaseDate: "2099-01-01",
            scope: "GLOBAL",
            status: "SCHEDULED",
            visibility: "PUBLIC",
            scheduledReleaseAt: new Date(Date.now() + 86400_000),
            primaryGenre: secretGenre,
          },
          {
            artistId: personalArtist.id,
            title: `Rec Personal Album ${ts}`,
            slug: `rec-personal-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "PERSONAL",
            uploaderUserId: alice.user.id,
            status: "PUBLISHED",
            visibility: "PRIVATE",
            primaryGenre: personalGenre,
          },
        ])
        .returning();
    createdAlbumIds.push(
      pubAlbum.id,
      privAlbum.id,
      draftAlbum.id,
      unlistedAlbum.id,
      schedAlbum.id,
      personalAlbum.id
    );

    const [
      pubSongA,
      pubSongB,
      privSong,
      draftSong,
      unlistedSong,
      schedSong,
      personalSong,
      coOccurPublicSong,
      coOccurPrivateSong,
    ] = await db
      .insert(songs)
      .values([
        {
          artistId: globalArtist.id,
          albumId: pubAlbum.id,
          title: `RecPubA_${ts}`,
          slug: `rec-pub-a-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 180,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 9000000,
          audioUrl: "https://cdn.groovy.test/rec-a.mp3",
        },
        {
          artistId: globalArtist.id,
          albumId: pubAlbum.id,
          title: `RecPubB_${ts}`,
          slug: `rec-pub-b-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 185,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 8000000,
          audioUrl: "https://cdn.groovy.test/rec-b.mp3",
        },
        {
          artistId: globalArtist.id,
          albumId: privAlbum.id,
          title: `RecPriv_${ts}`,
          slug: `rec-priv-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 180,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 99999999,
          audioUrl: "https://cdn.groovy.test/rec-priv.mp3",
        },
        {
          artistId: globalArtist.id,
          albumId: draftAlbum.id,
          title: `RecDraft_${ts}`,
          slug: `rec-draft-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 180,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 99999999,
          audioUrl: "https://cdn.groovy.test/rec-draft.mp3",
        },
        {
          artistId: globalArtist.id,
          albumId: unlistedAlbum.id,
          title: `RecUnlisted_${ts}`,
          slug: `rec-unlisted-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 180,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 99999999,
          audioUrl: "https://cdn.groovy.test/rec-unlisted.mp3",
        },
        {
          artistId: globalArtist.id,
          albumId: schedAlbum.id,
          title: `RecSched_${ts}`,
          slug: `rec-sched-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 180,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 99999999,
          audioUrl: "https://cdn.groovy.test/rec-sched.mp3",
        },
        {
          artistId: personalArtist.id,
          albumId: personalAlbum.id,
          title: `RecPersonal_${ts}`,
          slug: `rec-personal-${ts}`,
          primaryGenre: personalGenre,
          durationSeconds: 180,
          scope: "PERSONAL",
          uploaderUserId: alice.user.id,
          processingStatus: "READY",
          playsCount: 99999999,
          audioUrl: "https://cdn.groovy.test/rec-personal.mp3",
        },
        {
          artistId: globalArtist.id,
          albumId: pubAlbum.id,
          title: `RecCoPublic_${ts}`,
          slug: `rec-co-pub-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 190,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 100,
          audioUrl: "https://cdn.groovy.test/rec-copub.mp3",
        },
        {
          artistId: globalArtist.id,
          albumId: pubAlbum.id,
          title: `RecCoPrivateOnly_${ts}`,
          slug: `rec-co-priv-${ts}`,
          primaryGenre: publicGenre,
          durationSeconds: 190,
          scope: "GLOBAL",
          processingStatus: "READY",
          playsCount: 500,
          audioUrl: "https://cdn.groovy.test/rec-copriv.mp3",
        },
      ])
      .returning();
    createdSongIds.push(
      pubSongA.id,
      pubSongB.id,
      privSong.id,
      draftSong.id,
      unlistedSong.id,
      schedSong.id,
      personalSong.id,
      coOccurPublicSong.id,
      coOccurPrivateSong.id
    );

    const hiddenSongIds = new Set([privSong.id, draftSong.id, unlistedSong.id, schedSong.id]);

    // 1. Test limit cache keys + hidden song exclusion on /global-hits & /for-you
    console.log("1️⃣ Testing limit-aware cache keys and song visibility filtering...");
    const hits1 = await app.inject({
      method: "GET",
      url: "/api/v1/recommendations/global-hits?limit=1",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    const hits2 = await app.inject({
      method: "GET",
      url: "/api/v1/recommendations/global-hits?limit=2",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    assert(hits1.statusCode === 200 && hits2.statusCode === 200, "global-hits failed");
    assert(hits1.json().tracks.length === 1, `Expected 1 track for limit=1, got ${hits1.json().tracks.length}`);
    assert(hits2.json().tracks.length === 2, `Expected 2 tracks for limit=2 (not stale limit=1 cache), got ${hits2.json().tracks.length}`);

    for (const track of hits2.json().tracks) {
      assert(!hiddenSongIds.has(track.id), `global-hits leaked hidden track ${track.title}`);
    }

    // 2. Test PERSONAL artist rejection on /artist/:id/similar
    console.log("2️⃣ Testing PERSONAL artist rejection on /artist/:idOrSlug/similar...");
    const simPersonalRes = await app.inject({
      method: "GET",
      url: `/api/v1/recommendations/artist/${personalArtist.id}/similar`,
    });
    assert(simPersonalRes.statusCode === 404, `Expected 404 for PERSONAL artist similar, got ${simPersonalRes.statusCode}`);

    // 3. Test radio seed blocking on PRIVATE/DRAFT/UNLISTED/PERSONAL
    console.log("3️⃣ Testing track radio seed gating...");
    for (const badId of [privSong.id, draftSong.id, unlistedSong.id, personalSong.id]) {
      const radioRes = await app.inject({
        method: "GET",
        url: `/api/v1/recommendations/radio/${badId}`,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      assert(radioRes.statusCode === 200, "radio route failed");
      const body = radioRes.json();
      assert(body.seedSong === null && body.tracks.length === 0, `Radio leaked unauthorized seed ${badId}`);
    }

    // 4. Test taste profile GLOBAL_ONLY vs MIXED
    console.log("4️⃣ Testing getUserTasteProfile isolation in GLOBAL_ONLY vs MIXED...");
    await db.insert(songLikes).values([
      { userId: alice.user.id, songId: personalSong.id },
      { userId: alice.user.id, songId: privSong.id },
      { userId: alice.user.id, songId: pubSongA.id },
    ]);
    await db
      .update(songs)
      .set({ uploaderUserId: aliceMixed.user.id })
      .where(inArray(songs.id, [personalSong.id]));
    await db.insert(songLikes).values({ userId: aliceMixed.user.id, songId: personalSong.id });
    await cacheManager.invalidateRecommendationsForUser(alice.user.id);
    await cacheManager.invalidateRecommendationsForUser(aliceMixed.user.id);

    const globalTaste = await recsService.getUserTasteProfile(alice.user.id);
    const globalGenres = new Set(globalTaste.topGenres.map((g) => g.genre));
    assert(globalGenres.has(publicGenre), "Expected publicGenre in GLOBAL_ONLY taste profile");
    assert(!globalGenres.has(personalGenre), "PERSONAL song leaked into GLOBAL_ONLY taste profile");
    assert(!globalGenres.has(secretGenre), "PRIVATE song leaked into taste profile");

    const mixedTaste = await recsService.getUserTasteProfile(aliceMixed.user.id);
    assert(
      mixedTaste.topGenres.some((g) => g.genre === personalGenre),
      "Expected owned PERSONAL song genre in MIXED taste profile"
    );

    // 5. Test playlist-assisted co-occurrence only uses PUBLIC playlists & hides PRIVATE saved playlists
    console.log("5️⃣ Testing playlist-assisted co-occurrence visibility...");
    const [aliceOwnedPl, bobPublicPl, bobPrivatePl] = await db
      .insert(playlists)
      .values([
        { ownerId: alice.user.id, title: `Alice Seed Pl ${ts}`, visibility: "PUBLIC", isPublic: true },
        { ownerId: bob.user.id, title: `Bob Pub Co Pl ${ts}`, visibility: "PUBLIC", isPublic: true },
        { ownerId: bob.user.id, title: `Bob Priv Co Pl ${ts}`, visibility: "PRIVATE", isPublic: false },
      ])
      .returning();
    createdPlaylistIds.push(aliceOwnedPl.id, bobPublicPl.id, bobPrivatePl.id);

    await db.insert(playlistSongs).values([
      { playlistId: aliceOwnedPl.id, songId: pubSongA.id, addedByUserId: alice.user.id, position: 0 },
      { playlistId: bobPublicPl.id, songId: pubSongA.id, addedByUserId: bob.user.id, position: 0 },
      { playlistId: bobPublicPl.id, songId: coOccurPublicSong.id, addedByUserId: bob.user.id, position: 1 },
      { playlistId: bobPrivatePl.id, songId: pubSongA.id, addedByUserId: bob.user.id, position: 0 },
      { playlistId: bobPrivatePl.id, songId: coOccurPrivateSong.id, addedByUserId: bob.user.id, position: 1 },
    ]);
    await db.insert(userLibraryPlaylists).values({ userId: alice.user.id, playlistId: bobPrivatePl.id });

    const plAssistRes = await app.inject({
      method: "GET",
      url: "/api/v1/recommendations/playlist-assisted?limit=10",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    assert(plAssistRes.statusCode === 200, "playlist-assisted failed");
    const assistedIds = new Set(plAssistRes.json().tracks.map((t: any) => t.id));
    assert(assistedIds.has(coOccurPublicSong.id), "Expected PUBLIC co-occurring song");
    assert(!assistedIds.has(coOccurPrivateSong.id), "Co-occurrence leaked song from PRIVATE playlist");

    // 6. Test /home TTL & forgotten favorites caching + heavy rotation exclusion of hidden songs
    console.log("6️⃣ Testing /home 300s TTL, forgotten favorites cache, & heavy rotation filtering...");
    const oldDate = new Date(Date.now() - 40 * 86400_000);
    const recentDate = new Date(Date.now() - 2 * 86400_000);
    await db.insert(listeningHistory).values([
      { userId: alice.user.id, songId: pubSongB.id, durationListenedSeconds: 180, completed: true, playedAt: oldDate },
      { userId: alice.user.id, songId: pubSongB.id, durationListenedSeconds: 180, completed: true, playedAt: oldDate },
      { userId: alice.user.id, songId: pubSongB.id, durationListenedSeconds: 180, completed: true, playedAt: oldDate },
      { userId: alice.user.id, songId: privSong.id, durationListenedSeconds: 180, completed: true, playedAt: recentDate },
      { userId: alice.user.id, songId: privSong.id, durationListenedSeconds: 180, completed: true, playedAt: recentDate },
      { userId: alice.user.id, songId: pubSongA.id, durationListenedSeconds: 180, completed: true, playedAt: recentDate },
    ]);
    await cacheManager.invalidateRecommendationsForUser(alice.user.id);

    const homeRes = await app.inject({
      method: "GET",
      url: "/api/v1/recommendations/home",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    assert(homeRes.statusCode === 200, "GET /home failed");
    const homeFeed = homeRes.json().feed;
    assert(
      !homeFeed.heavyRotation.some((t: any) => hiddenSongIds.has(t.id)),
      "heavyRotation leaked PRIVATE/DRAFT song"
    );
    assert(
      !homeFeed.forYou.some((t: any) => hiddenSongIds.has(t.id)),
      "forYou leaked PRIVATE/DRAFT song"
    );
    assert(
      homeFeed.forgottenFavorites.some((t: any) => t.id === pubSongB.id),
      "forgottenFavorites missing old public favorite"
    );

    const homeKeys = await redis.keys(`groovy:rec:home:${alice.user.id}:*`);
    const forgottenKeys = await redis.keys(`groovy:rec:forgotten:${alice.user.id}:*`);
    assert(homeKeys.length > 0, "Expected cached homeFeed key in Redis");
    assert(forgottenKeys.length > 0, "Expected cached forgottenFavorites key in Redis");
    const homeTtl = await redis.ttl(homeKeys[0]);
    assert(homeTtl > 60 && homeTtl <= 300, `Expected home TTL in (60, 300], got ${homeTtl}`);

    console.log("   ✅ All recommendation visibility, privacy & caching assertions passed!");
    console.log("\n🎉 ALL RECOMMENDATIONS TESTS PASSED SUCCESSFULLY!");
  } finally {
    if (createdPlaylistIds.length > 0) {
      await db.delete(playlists).where(inArray(playlists.id, createdPlaylistIds));
    }
    if (createdSongIds.length > 0) {
      await db.delete(songs).where(inArray(songs.id, createdSongIds));
    }
    if (createdAlbumIds.length > 0) {
      await db.delete(albums).where(inArray(albums.id, createdAlbumIds));
    }
    if (createdArtistIds.length > 0) {
      await db.delete(artistProfiles).where(inArray(artistProfiles.id, createdArtistIds));
    }
    if (createdUserIds.length > 0) {
      for (const uid of createdUserIds) {
        const keys = await redis.keys(`groovy:rec:*${uid}*`);
        if (keys.length > 0) await redis.del(...keys);
      }
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await redis.quit();
    await pgClient.end();
  }
}

runRecommendationsTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("❌ Recommendations test failed:", err);
    process.exit(1);
  });
