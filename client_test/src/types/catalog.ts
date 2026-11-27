export type AlbumType = "ALBUM" | "SINGLE" | "EP" | "MIXTAPE" | "LP";

export type ReleaseStatus = "DRAFT" | "SCHEDULED" | "PUBLISHED" | "ARCHIVED";
export type ReleaseVisibility = "PUBLIC" | "UNLISTED" | "PRIVATE";

export type CreditRole =
  | "PRIMARY"
  | "FEATURED"
  | "PRODUCER"
  | "COMPOSER"
  | "LYRICIST"
  | "ENGINEER"
  | "MIX_AND_MASTER"
  | "OTHER";

export interface SongCredit {
  songId?: string;
  artistId: string;
  stageName: string;
  slug: string;
  verified: boolean;
  role: CreditRole;
}

export interface SongCreditInput {
  artistId: string;
  role?: CreditRole;
}

export interface InitialTrackInput {
  title: string;
  slug?: string;
  genre?: string;
  primaryGenre?: string;
  subGenre?: string;
  moods?: string[];
  tags?: string[];
  bpm?: number | null;
  musicalKey?: string | null;
  energy?: number | null;
  durationSeconds?: number;
  trackNumber?: number;
  discNumber?: number;
  isExplicit?: boolean;
  language?: string | null;
  isInstrumental?: boolean;
  isrc?: string | null;
  rawAudioKey?: string;
  audioUrl?: string;
  coverImageUrl?: string;
  credits?: SongCreditInput[];
}

export interface CreateAlbumInput {
  title: string;
  slug?: string;
  albumType?: AlbumType;
  visibility?: ReleaseVisibility;
  scheduledReleaseAt?: string | null;
  coverImageUrl: string;
  description?: string;
  genre?: string | null;
  primaryGenre?: string | null;
  subGenre?: string | null;
  moods?: string[];
  tags?: string[];
  releaseDate?: string;
  allowComments?: boolean;
  language?: string | null;
  isInstrumental?: boolean;
  isExplicit?: boolean;
  recordLabel?: string | null;
  copyrightLine?: string | null;
  upc?: string | null;
  tracks?: InitialTrackInput[];
}

export interface UpdateAlbumInput {
  title?: string;
  slug?: string;
  albumType?: AlbumType;
  visibility?: ReleaseVisibility;
  scheduledReleaseAt?: string | null;
  coverImageUrl?: string;
  description?: string | null;
  genre?: string | null;
  primaryGenre?: string | null;
  subGenre?: string | null;
  moods?: string[];
  tags?: string[];
  releaseDate?: string;
  allowComments?: boolean;
  language?: string | null;
  isInstrumental?: boolean;
  isExplicit?: boolean;
  recordLabel?: string | null;
  copyrightLine?: string | null;
  upc?: string | null;
}

export interface CreateSongInput {
  title: string;
  slug?: string;
  albumId?: string | null;
  genre?: string;
  primaryGenre?: string | null;
  subGenre?: string | null;
  moods?: string[];
  tags?: string[];
  bpm?: number | null;
  musicalKey?: string | null;
  energy?: number | null;
  durationSeconds?: number;
  trackNumber?: number;
  discNumber?: number;
  isExplicit?: boolean;
  language?: string | null;
  isInstrumental?: boolean;
  isrc?: string | null;
  rawAudioKey?: string;
  audioUrl?: string;
  coverImageUrl?: string | null;
  allowComments?: boolean;
  credits?: SongCreditInput[];
}

export interface UpdateSongInput {
  title?: string;
  slug?: string;
  albumId?: string | null;
  genre?: string | null;
  primaryGenre?: string | null;
  subGenre?: string | null;
  moods?: string[];
  tags?: string[];
  bpm?: number | null;
  musicalKey?: string | null;
  energy?: number | null;
  durationSeconds?: number;
  trackNumber?: number | null;
  discNumber?: number;
  isExplicit?: boolean;
  language?: string | null;
  isInstrumental?: boolean;
  isrc?: string | null;
  allowComments?: boolean;
  rawAudioKey?: string | null;
  audioUrl?: string | null;
  coverImageUrl?: string | null;
  credits?: SongCreditInput[];
}

export interface Song {
  id: string;
  artistId: string;
  albumId: string | null;
  title: string;
  slug: string;
  genre: string | null;
  primaryGenre?: string | null;
  subGenre?: string | null;
  moods?: string[];
  tags?: string[];
  bpm?: number | null;
  musicalKey?: string | null;
  energy?: number | null;
  durationSeconds: number;
  trackNumber: number | null;
  discNumber: number;
  isExplicit: boolean;
  language?: string | null;
  isInstrumental?: boolean;
  isrc?: string | null;
  rawAudioKey: string | null;
  audioUrl: string | null;
  coverImageUrl?: string | null;
  hlsManifestUrl: string | null;
  processingStatus: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";
  playsCount: number;
  likesCount: number;
  allowComments?: boolean;
  isStreamable?: boolean;
  scope?: "GLOBAL" | "PERSONAL";
  deletedAt?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface EnrichedSong extends Song {
  isLiked?: boolean;
  credits?: SongCredit[];
  artistStageName?: string;
  artistSlug?: string;
  artistVerified?: boolean;
  albumTitle?: string | null;
  albumSlug?: string | null;
  albumCoverImageUrl?: string | null;
  scheduledReleaseAt?: string | null;
}

export interface Album {
  id: string;
  artistId: string;
  title: string;
  slug: string;
  albumType: AlbumType;
  coverImageUrl: string;
  description: string | null;
  genre?: string | null;
  primaryGenre?: string | null;
  subGenre?: string | null;
  moods?: string[];
  tags?: string[];
  releaseDate: string;
  language?: string | null;
  isInstrumental?: boolean;
  isExplicit?: boolean;
  recordLabel?: string | null;
  copyrightLine?: string | null;
  upc?: string | null;
  status?: ReleaseStatus;
  visibility?: ReleaseVisibility;
  allowComments?: boolean;
  scheduledReleaseAt?: string | null;
  publishedAt?: string | null;
  shareToken?: string | null;
  preSavesCount?: number;
  likesCount: number;
  totalTracks: number;
  totalDurationSeconds: number;
  totalPlays?: number;
  scope?: "GLOBAL" | "PERSONAL";
  deletedAt?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface SiblingRelease {
  id: string;
  title: string;
  slug: string;
  albumType: AlbumType;
  coverImageUrl: string;
  releaseDate: string;
  totalTracks: number;
  artistStageName: string;
  artistSlug: string;
}

export interface AlbumDetail extends Album {
  artistUserId?: string;
  uploaderUserId?: string;
  artistStageName: string;
  artistSlug: string;
  artistVerified: boolean;
  artistBannerUrl?: string | null;
  artistAvatarUrl?: string | null;
  isOwner?: boolean;
  isLiked?: boolean;
  isUpcoming?: boolean;
  isPreSaved?: boolean;
  tracks: EnrichedSong[];
  moreByArtist?: SiblingRelease[];
}

export interface PreSavedRelease {
  albumId: string;
  title: string;
  slug: string;
  albumType: AlbumType;
  coverImageUrl: string;
  scheduledReleaseAt: string | null;
  releaseDate: string;
  totalTracks: number;
  totalDurationSeconds: number;
  preSavedAt: string;
  artistStageName: string;
  artistSlug: string;
  artistVerified: boolean;
}

export interface AppearsOnCredit {
  songId: string;
  role: CreditRole;
  songTitle: string;
  songSlug: string;
  songDuration: number;
  audioUrl: string | null;
  albumId?: string | null;
  albumTitle?: string | null;
  albumSlug?: string | null;
  coverImageUrl?: string | null;
  primaryArtistId?: string;
  primaryArtistName: string;
  primaryArtistSlug: string;
  primaryArtistAvatarUrl?: string | null;
}

export interface PersonalCollectionTrack {
  id: string;
  title: string;
  slug: string;
  durationSeconds: number;
  audioUrl: string | null;
  hlsManifestUrl: string | null;
  rawAudioKey: string | null;
  coverImageUrl: string | null;
  playsCount: number;
  likesCount: number;
  albumId?: string | null;
  albumSlug?: string | null;
  albumTitle: string | null;
  artistName: string;
  scope: string;
  isPersonal: boolean;
  isStreamable: boolean;
}

export interface DiscographyResponse {
  artist: {
    id: string;
    stageName: string;
  };
  upcoming?: (Album & { isUpcoming?: boolean; isPreSaved?: boolean })[];
  albums: Album[];
  eps: Album[];
  singles: Album[];
  mixtapes?: Album[];
  topTracks: EnrichedSong[];
  appearsOn: AppearsOnCredit[];
  inYourCollection?: PersonalCollectionTrack[];
}

export interface StudioReleasesResponse {
  artist: {
    id: string;
    stageName: string;
  };
  albums: Album[];
  songs: Song[];
}

export interface SearchAlbumsResponse {
  data: (Album & { artistStageName?: string; artistSlug?: string })[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface SearchSongsResponse {
  data: EnrichedSong[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
