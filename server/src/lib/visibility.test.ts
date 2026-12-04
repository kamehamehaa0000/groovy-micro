import { eq, inArray } from "drizzle-orm";
import { app, bootstrap, redis } from "../index";
import { client as pgClient, db } from "../db";
import {
  albums,
  artistProfiles,
  comments,
  playlistSongs,
  playlists,
  songCredits,
  songLikes,
  songs,
  userFollows,
  userLibraryPlaylists,
  users,
} from "../db/schema";
import { AuthService } from "../modules/auth/auth.service";
import { followsCacheService } from "./cache";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

async function runVisibilityTests() {
  console.log("🔒 Running Cross-Module Visibility & Privacy Regression Suite...\n");

  await bootstrap({ listen: false });
  const authService = new AuthService(app);
  const ts = Date.now();

  const createdUserIds: string[] = [];
  const createdArtistIds: string[] = [];
  const createdAlbumIds: string[] = [];
  const createdSongIds: string[] = [];
  const createdPlaylistIds: string[] = [];

  const createUser = async (name: string, role: "LISTENER" | "ARTIST" = "LISTENER", isPrivateAccount = false) => {
    const email = `vis_${name.toLowerCase().replace(/[^a-z0-9]/g, "_")}_${ts}_${Math.random().toString(36).slice(2, 6)}@groovy.test`;
    const [u] = await db
      .insert(users)
      .values({
        email,
        displayName: name,
        role,
        isEmailVerified: true,
        isPrivateAccount,
        libraryPrivacy: "PUBLIC",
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

  try {
    const artistOwner = await createUser("Artist Owner", "ARTIST");
    const creditedArtistUser = await createUser("Credited Artist", "ARTIST");
    const alice = await createUser("Alice Viewer");
    const bob = await createUser("Bob Private", "LISTENER", true);
    const follower = await createUser("Follower User");

    const [globalArtist] = await db
      .insert(artistProfiles)
      .values({
        userId: artistOwner.user.id,
        stageName: `VisGlobalArtist_${ts}`,
        slug: `vis-global-artist-${ts}`,
        scope: "GLOBAL",
        verified: true,
      })
      .returning();
    createdArtistIds.push(globalArtist.id);

    const [creditedArtist] = await db
      .insert(artistProfiles)
      .values({
        userId: creditedArtistUser.user.id,
        stageName: `VisCreditedArtist_${ts}`,
        slug: `vis-credited-artist-${ts}`,
        scope: "GLOBAL",
      })
      .returning();
    createdArtistIds.push(creditedArtist.id);

    const [personalArtist] = await db
      .insert(artistProfiles)
      .values({
        stageName: `VisPersonalArtist_${ts}`,
        slug: `vis-personal-artist-${ts}`,
        scope: "PERSONAL",
        ownerUserId: alice.user.id,
      })
      .returning();
    createdArtistIds.push(personalArtist.id);

    // Seed albums across visibility/status states
    const secretTag = `vissecrettag_${ts}`;
    const publicTag = `vispublictag_${ts}`;
    const shareTok = `tok_${ts}_unlisted`;

    const [pubAlbum, privAlbum, unlistedAlbum, draftAlbum, schedAlbum, personalAlbum] =
      await db
        .insert(albums)
        .values([
          {
            artistId: globalArtist.id,
            title: `Vis Public Album ${ts}`,
            slug: `vis-pub-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "PUBLISHED",
            visibility: "PUBLIC",
            tags: [publicTag],
            publishedAt: new Date(),
          },
          {
            artistId: globalArtist.id,
            title: `Vis Private Album ${ts}`,
            slug: `vis-priv-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "PUBLISHED",
            visibility: "PRIVATE",
            tags: [secretTag],
          },
          {
            artistId: globalArtist.id,
            title: `Vis Unlisted Album ${ts}`,
            slug: `vis-unlisted-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "PUBLISHED",
            visibility: "UNLISTED",
            shareToken: shareTok,
          },
          {
            artistId: globalArtist.id,
            title: `Vis Draft Album ${ts}`,
            slug: `vis-draft-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "GLOBAL",
            status: "DRAFT",
            visibility: "PUBLIC",
            tags: [secretTag],
          },
          {
            artistId: globalArtist.id,
            title: `Vis Scheduled Album ${ts}`,
            slug: `vis-sched-album-${ts}`,
            releaseDate: "2099-01-01",
            scope: "GLOBAL",
            status: "SCHEDULED",
            visibility: "PUBLIC",
            scheduledReleaseAt: new Date(Date.now() + 86400_000),
          },
          {
            artistId: personalArtist.id,
            title: `Vis Personal Album ${ts}`,
            slug: `vis-personal-album-${ts}`,
            releaseDate: "2026-01-01",
            scope: "PERSONAL",
            uploaderUserId: alice.user.id,
            status: "PUBLISHED",
            visibility: "PRIVATE",
          },
        ])
        .returning();
    createdAlbumIds.push(
      pubAlbum.id,
      privAlbum.id,
      unlistedAlbum.id,
      draftAlbum.id,
      schedAlbum.id,
      personalAlbum.id
    );

    const [pubSong, privSong, unlistedSong, draftSong, schedSong, personalSong] =
      await db
        .insert(songs)
        .values([
          {
            artistId: globalArtist.id,
            albumId: pubAlbum.id,
            title: `VisPublicTrack_${ts}`,
            slug: `vis-pub-track-${ts}`,
            durationSeconds: 180,
            scope: "GLOBAL",
            processingStatus: "READY",
            audioUrl: "https://cdn.groovy.test/pub.mp3",
            hlsManifestUrl: "https://cdn.groovy.test/hls/pub/master.m3u8",
          },
          {
            artistId: globalArtist.id,
            albumId: privAlbum.id,
            title: `VisPrivateTrack_${ts}`,
            slug: `vis-priv-track-${ts}`,
            durationSeconds: 180,
            scope: "GLOBAL",
            processingStatus: "READY",
            audioUrl: "https://cdn.groovy.test/priv.mp3",
          },
          {
            artistId: globalArtist.id,
            albumId: unlistedAlbum.id,
            title: `VisUnlistedTrack_${ts}`,
            slug: `vis-unlisted-track-${ts}`,
            durationSeconds: 180,
            scope: "GLOBAL",
            processingStatus: "READY",
            audioUrl: "https://cdn.groovy.test/unlisted.mp3",
          },
          {
            artistId: globalArtist.id,
            albumId: draftAlbum.id,
            title: `VisDraftTrack_${ts}`,
            slug: `vis-draft-track-${ts}`,
            durationSeconds: 180,
            scope: "GLOBAL",
            processingStatus: "READY",
            audioUrl: "https://cdn.groovy.test/draft.mp3",
          },
          {
            artistId: globalArtist.id,
            albumId: schedAlbum.id,
            title: `VisSchedTrack_${ts}`,
            slug: `vis-sched-track-${ts}`,
            durationSeconds: 180,
            scope: "GLOBAL",
            processingStatus: "READY",
            audioUrl: "https://cdn.groovy.test/sched.mp3",
          },
          {
            artistId: personalArtist.id,
            albumId: personalAlbum.id,
            title: `VisPersonalTrack_${ts}`,
            slug: `vis-personal-track-${ts}`,
            durationSeconds: 180,
            scope: "PERSONAL",
            uploaderUserId: alice.user.id,
            processingStatus: "READY",
            audioUrl: "https://cdn.groovy.test/personal.mp3",
          },
        ])
        .returning();
    createdSongIds.push(
      pubSong.id,
      privSong.id,
      unlistedSong.id,
      draftSong.id,
      schedSong.id,
      personalSong.id
    );

    // Add featured credits so Appears-On also checks visibility
    await db.insert(songCredits).values([
      { songId: pubSong.id, artistId: creditedArtist.id, role: "FEATURED" },
      { songId: privSong.id, artistId: creditedArtist.id, role: "FEATURED" },
      { songId: draftSong.id, artistId: creditedArtist.id, role: "FEATURED" },
    ]);

    // -------------------------------------------------------------------------
    // 1. CATALOG GATES (songs/:id, songs/:id/stream, albums/:id, searchSongs, discography)
    // -------------------------------------------------------------------------
    console.log("1️⃣ Testing catalog getSongById, stream, getAlbumById, searchSongs & discography...");
    for (const [label, songId] of [
      ["PRIVATE", privSong.id],
      ["DRAFT", draftSong.id],
      ["UNLISTED_NO_TOKEN", unlistedSong.id],
      ["PERSONAL", personalSong.id],
    ] as const) {
      const metaRes = await app.inject({
        method: "GET",
        url: `/api/v1/songs/${songId}`,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      assert(metaRes.statusCode === 404, `Expected 404 for ${label} song metadata, got ${metaRes.statusCode}`);

      const streamRes = await app.inject({
        method: "GET",
        url: `/api/v1/songs/${songId}/stream`,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      assert(streamRes.statusCode === 404, `Expected 404 for ${label} song stream, got ${streamRes.statusCode}`);
    }

    // Draft album also 404 to non-owner, 200 to owner
    const draftAlbumAnon = await app.inject({ method: "GET", url: `/api/v1/albums/${draftAlbum.id}` });
    assert(draftAlbumAnon.statusCode === 404, `Expected 404 for DRAFT album, got ${draftAlbumAnon.statusCode}`);
    const draftAlbumOwner = await app.inject({
      method: "GET",
      url: `/api/v1/albums/${draftAlbum.id}`,
      headers: { authorization: `Bearer ${artistOwner.token}` },
    });
    assert(draftAlbumOwner.statusCode === 200, `Expected 200 for owner DRAFT album, got ${draftAlbumOwner.statusCode}`);

    // Unlisted song accessible with valid shareToken
    const unlistedWithToken = await app.inject({
      method: "GET",
      url: `/api/v1/songs/${unlistedSong.id}?shareToken=${shareTok}`,
    });
    assert(unlistedWithToken.statusCode === 200, `Expected 200 for UNLISTED song with token, got ${unlistedWithToken.statusCode}`);
    const unlistedStreamWithToken = await app.inject({
      method: "GET",
      url: `/api/v1/songs/${unlistedSong.id}/stream?shareToken=${shareTok}`,
    });
    assert(unlistedStreamWithToken.statusCode === 200, `Expected 200 for UNLISTED stream with token, got ${unlistedStreamWithToken.statusCode}`);

    // catalog searchSongs
    const catSearchRes = await app.inject({
      method: "GET",
      url: `/api/v1/songs?search=Vis`,
    });
    assert(catSearchRes.statusCode === 200, `catalog searchSongs failed`);
    const catIds = new Set((catSearchRes.json().data ?? []).map((s: any) => s.id));
    assert(catIds.has(pubSong.id), "catalog searchSongs missing PUBLIC song");
    assert(!catIds.has(privSong.id) && !catIds.has(draftSong.id) && !catIds.has(unlistedSong.id) && !catIds.has(schedSong.id), "catalog searchSongs leaked hidden song");

    // discography topTracks & appearsOn
    const discoRes = await app.inject({
      method: "GET",
      url: `/api/v1/artists/${creditedArtist.slug}/discography`,
    });
    assert(discoRes.statusCode === 200, "discography failed");
    const appearsIds = new Set((discoRes.json().appearsOn ?? []).map((s: any) => s.songId));
    assert(appearsIds.has(pubSong.id), "appearsOn missing public song");
    assert(!appearsIds.has(privSong.id) && !appearsIds.has(draftSong.id), "appearsOn leaked private/draft song");
    console.log("   ✅ Catalog routes strictly enforced");

    // -------------------------------------------------------------------------
    // 2. SEARCH MODULE
    // -------------------------------------------------------------------------
    console.log("2️⃣ Testing global search songs + artist EXISTS filter...");
    const secretSearchRes = await app.inject({
      method: "GET",
      url: `/api/v1/search?q=${encodeURIComponent(secretTag)}`,
    });
    assert(secretSearchRes.statusCode === 200, "search failed");
    assert((secretSearchRes.json().artists ?? []).length === 0, "Artist leaked via PRIVATE/DRAFT album tag in EXISTS subquery");

    const globalSongSearchRes = await app.inject({
      method: "GET",
      url: `/api/v1/search?q=${encodeURIComponent(`Track_${ts}`)}&type=songs`,
    });
    const globalSongIds = new Set((globalSongSearchRes.json().songs ?? []).map((s: any) => s.id));
    assert(globalSongIds.has(pubSong.id), "search missing public song");
    assert(!globalSongIds.has(privSong.id) && !globalSongIds.has(unlistedSong.id) && !globalSongIds.has(draftSong.id), "search leaked non-public song");
    console.log("   ✅ Global search blocks PRIVATE/UNLISTED/DRAFT songs and artist tag leaks");

    // -------------------------------------------------------------------------
    // 3. USERS LIBRARY & FOLLOWS PERSONAL ARTIST
    // -------------------------------------------------------------------------
    console.log("3️⃣ Testing users/:id/library liked songs & PERSONAL artist follow block...");
    await db.insert(songLikes).values([
      { userId: alice.user.id, songId: pubSong.id },
      { userId: alice.user.id, songId: privSong.id },
      { userId: alice.user.id, songId: personalSong.id },
    ]);

    const aliceLibRes = await app.inject({
      method: "GET",
      url: `/api/v1/users/${alice.user.id}/library`,
      headers: { authorization: `Bearer ${follower.token}` },
    });
    assert(aliceLibRes.statusCode === 200, `users/:id/library failed: ${aliceLibRes.body}`);
    const libBody = aliceLibRes.json();
    assert(libBody.likedSongs?.totalCount === 1, `Expected likedSongs.totalCount === 1, got ${libBody.likedSongs?.totalCount}`);
    assert(libBody.likedSongs?.items?.length === 1 && libBody.likedSongs.items[0].id === pubSong.id, "users/:id/library leaked PERSONAL or PRIVATE liked songs");

    let personalFollowBlocked = false;
    try {
      await followsCacheService.followArtist(bob.user.id, personalArtist.id);
    } catch {
      personalFollowBlocked = true;
    }
    assert(personalFollowBlocked, "followArtist allowed following a PERSONAL artist");
    console.log("   ✅ Shared library filters out PERSONAL/PRIVATE likes and followArtist blocks PERSONAL artists");

    // -------------------------------------------------------------------------
    // 4. PLAYLISTS (save, addTracks, listCollaborators, getPlaylistById PERSONAL leak)
    // -------------------------------------------------------------------------
    console.log("4️⃣ Testing playlists save, addTracks, collaborators & made-public PERSONAL scrub...");
    const unlistedPlTok = `pl_share_${ts}`;
    const [privPlaylist, unlistedPlaylist, flippedPublicPlaylist] = await db
      .insert(playlists)
      .values([
        {
          ownerId: alice.user.id,
          title: `Priv Playlist ${ts}`,
          visibility: "PRIVATE",
          isPublic: false,
        },
        {
          ownerId: alice.user.id,
          title: `Unlisted Playlist ${ts}`,
          visibility: "UNLISTED",
          isPublic: false,
          isCollaborative: true,
          shareToken: unlistedPlTok,
          collaborationToken: `pl_collab_${ts}`,
        },
        {
          ownerId: alice.user.id,
          title: `Flipped Public Playlist ${ts}`,
          visibility: "PUBLIC",
          isPublic: true,
        },
      ])
      .returning();
    createdPlaylistIds.push(privPlaylist.id, unlistedPlaylist.id, flippedPublicPlaylist.id);

    await db.insert(playlistSongs).values([
      { playlistId: flippedPublicPlaylist.id, songId: personalSong.id, addedByUserId: alice.user.id, position: 0 },
      { playlistId: flippedPublicPlaylist.id, songId: pubSong.id, addedByUserId: alice.user.id, position: 1 },
    ]);

    const savePriv = await app.inject({
      method: "POST",
      url: `/api/v1/playlists/${privPlaylist.id}/save`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    assert(savePriv.statusCode === 403, `Expected 403 saving PRIVATE playlist, got ${savePriv.statusCode}`);

    const saveUnlistedNoTok = await app.inject({
      method: "POST",
      url: `/api/v1/playlists/${unlistedPlaylist.id}/save`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    assert(saveUnlistedNoTok.statusCode === 403, `Expected 403 saving UNLISTED playlist without token, got ${saveUnlistedNoTok.statusCode}`);

    const saveUnlistedWithTok = await app.inject({
      method: "POST",
      url: `/api/v1/playlists/${unlistedPlaylist.id}/save?shareToken=${unlistedPlTok}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    assert(saveUnlistedWithTok.statusCode === 200, `Expected 200 saving UNLISTED playlist with token, got ${saveUnlistedWithTok.statusCode}`);

    const collabNoTok = await app.inject({
      method: "GET",
      url: `/api/v1/playlists/${unlistedPlaylist.id}/collaborators`,
      headers: { authorization: `Bearer ${follower.token}` },
    });
    assert(collabNoTok.statusCode === 403, `Expected 403 on UNLISTED collaborators without token, got ${collabNoTok.statusCode}`);

    const collabWithTok = await app.inject({
      method: "GET",
      url: `/api/v1/playlists/${unlistedPlaylist.id}/collaborators?shareToken=${unlistedPlTok}`,
      headers: { authorization: `Bearer ${follower.token}` },
    });
    assert(collabWithTok.statusCode === 200, `Expected 200 on UNLISTED collaborators with shareToken, got ${collabWithTok.statusCode}`);

    const addBlockedTracks = await app.inject({
      method: "POST",
      url: `/api/v1/playlists/${privPlaylist.id}/tracks`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { songIds: [privSong.id, draftSong.id] },
    });
    assert(addBlockedTracks.statusCode === 400, `Expected 400 adding PRIVATE/DRAFT global tracks as non-owner, got ${addBlockedTracks.statusCode}`);

    const addAllowedScheduledAndUnlisted = await app.inject({
      method: "POST",
      url: `/api/v1/playlists/${privPlaylist.id}/tracks`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { songIds: [schedSong.id, unlistedSong.id] },
    });
    assert(addAllowedScheduledAndUnlisted.statusCode === 200, `Expected 200 adding SCHEDULED/UNLISTED tracks, got ${addAllowedScheduledAndUnlisted.body}`);

    const flippedPlOther = await app.inject({
      method: "GET",
      url: `/api/v1/playlists/${flippedPublicPlaylist.id}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    assert(flippedPlOther.statusCode === 200, "public playlist read failed");
    const flippedTrackIds = (flippedPlOther.json().tracks ?? []).map((t: any) => t.songId);
    assert(!flippedTrackIds.includes(personalSong.id) && flippedTrackIds.includes(pubSong.id), "getPlaylistById leaked PERSONAL track to another user");
    console.log("   ✅ Playlists save, addTracks, collaborators & getPlaylistById gates verified");

    // -------------------------------------------------------------------------
    // 5. LIBRARY/ME & SOCIAL PRIVACY / FEED
    // -------------------------------------------------------------------------
    console.log("5️⃣ Testing library/me & social followers/following + feed...");
    await db.insert(userLibraryPlaylists).values({ userId: bob.user.id, playlistId: privPlaylist.id });
    const bobLibraryRes = await app.inject({
      method: "GET",
      url: "/api/v1/library/me",
      headers: { authorization: `Bearer ${bob.token}` },
    });
    assert(bobLibraryRes.statusCode === 200, "library/me failed");
    const bobSavedPlaylistIds = new Set((bobLibraryRes.json().playlists ?? []).map((p: any) => p.id));
    assert(!bobSavedPlaylistIds.has(privPlaylist.id), "library/me exposed saved PRIVATE playlist");

    // Private social graph
    const followersAnon = await app.inject({ method: "GET", url: `/api/v1/social/users/${bob.user.id}/followers` });
    assert(followersAnon.statusCode === 403, `Expected 403 for anon on private followers, got ${followersAnon.statusCode}`);

    const followingNonFollower = await app.inject({
      method: "GET",
      url: `/api/v1/social/users/${bob.user.id}/following`,
      headers: { authorization: `Bearer ${follower.token}` },
    });
    assert(followingNonFollower.statusCode === 403, `Expected 403 for non-follower on private following, got ${followingNonFollower.statusCode}`);

    // Make follower accepted on Bob + follow Alice for feed check
    await db.insert(userFollows).values([
      { followerId: follower.user.id, followingId: bob.user.id, status: "ACCEPTED" },
      { followerId: follower.user.id, followingId: alice.user.id, status: "ACCEPTED" },
    ]);

    const followersAccepted = await app.inject({
      method: "GET",
      url: `/api/v1/social/users/${bob.user.id}/followers`,
      headers: { authorization: `Bearer ${follower.token}` },
    });
    assert(followersAccepted.statusCode === 200, `Expected 200 for accepted follower, got ${followersAccepted.statusCode}`);

    const feedRes = await app.inject({
      method: "GET",
      url: "/api/v1/social/feed?filter=friends&limit=50",
      headers: { authorization: `Bearer ${follower.token}` },
    });
    assert(feedRes.statusCode === 200, "social feed failed");
    const feedTargetIds = new Set((feedRes.json().items ?? []).map((i: any) => i.target?.id));
    assert(feedTargetIds.has(pubSong.id), "social feed missing PUBLIC liked song");
    assert(!feedTargetIds.has(personalSong.id) && !feedTargetIds.has(privSong.id), "social feed leaked PERSONAL or PRIVATE liked song");
    console.log("   ✅ Library & Social privacy + feed filters verified");

    // -------------------------------------------------------------------------
    // 6. COMMENTS GATE
    // -------------------------------------------------------------------------
    console.log("6️⃣ Testing comments gate on PRIVATE, DRAFT, PERSONAL, and UNLISTED targets...");
    for (const [label, qs, body] of [
      ["PRIVATE_SONG", `songId=${privSong.id}`, { songId: privSong.id, content: "nope" }],
      ["DRAFT_ALBUM", `albumId=${draftAlbum.id}`, { albumId: draftAlbum.id, content: "nope" }],
      ["PERSONAL_SONG", `songId=${personalSong.id}`, { songId: personalSong.id, content: "nope" }],
      ["PRIVATE_PLAYLIST", `playlistId=${privPlaylist.id}`, { playlistId: privPlaylist.id, content: "nope" }],
      ["UNLISTED_SONG_NO_TOK", `songId=${unlistedSong.id}`, { songId: unlistedSong.id, content: "nope" }],
    ] as const) {
      const getC = await app.inject({
        method: "GET",
        url: `/api/v1/comments?${qs}`,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      assert(getC.statusCode === 404, `Expected 404 listing comments for ${label}, got ${getC.statusCode}`);

      const postC = await app.inject({
        method: "POST",
        url: "/api/v1/comments",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: body,
      });
      assert(postC.statusCode === 404, `Expected 404 creating comment for ${label}, got ${postC.statusCode}`);
    }

    const unlistedCommentOk = await app.inject({
      method: "POST",
      url: "/api/v1/comments",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        songId: unlistedSong.id,
        shareToken: shareTok,
        content: "Great unlisted track!",
      },
    });
    assert(unlistedCommentOk.statusCode === 201, `Expected 201 commenting on UNLISTED song with token, got ${unlistedCommentOk.statusCode}: ${unlistedCommentOk.body}`);
    const createdCommentId = unlistedCommentOk.json().comment.id;

    const getUnlistedCommentsOk = await app.inject({
      method: "GET",
      url: `/api/v1/comments?songId=${unlistedSong.id}&shareToken=${shareTok}`,
    });
    assert(getUnlistedCommentsOk.statusCode === 200, "GET comments for UNLISTED with token failed");

    const voteBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/comments/${createdCommentId}/vote`,
      headers: { authorization: `Bearer ${follower.token}` },
      payload: { vote: 1 },
    });
    assert(voteBlocked.statusCode === 404, `Expected 404 voting on UNLISTED comment without shareToken, got ${voteBlocked.statusCode}`);

    const voteOk = await app.inject({
      method: "POST",
      url: `/api/v1/comments/${createdCommentId}/vote`,
      headers: { authorization: `Bearer ${follower.token}` },
      payload: { vote: 1, shareToken: shareTok },
    });
    assert(voteOk.statusCode === 200, `Expected 200 voting on UNLISTED comment with shareToken, got ${voteOk.statusCode}`);

    console.log("   ✅ Comments GET/POST/vote gates verified");
    console.log("\n🎉 ALL CROSS-MODULE VISIBILITY & PRIVACY TESTS PASSED!");
  } finally {
    if (createdPlaylistIds.length > 0) {
      await db.delete(comments).where(inArray(comments.playlistId, createdPlaylistIds));
      await db.delete(playlists).where(inArray(playlists.id, createdPlaylistIds));
    }
    if (createdSongIds.length > 0) {
      await db.delete(comments).where(inArray(comments.songId, createdSongIds));
      await db.delete(songs).where(inArray(songs.id, createdSongIds));
    }
    if (createdAlbumIds.length > 0) {
      await db.delete(comments).where(inArray(comments.albumId, createdAlbumIds));
      await db.delete(albums).where(inArray(albums.id, createdAlbumIds));
    }
    if (createdArtistIds.length > 0) {
      await db.delete(artistProfiles).where(inArray(artistProfiles.id, createdArtistIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await redis.quit();
    await pgClient.end();
  }
}

runVisibilityTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("❌ Visibility test failed:", err);
    process.exit(1);
  });
