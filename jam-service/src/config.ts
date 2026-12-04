import { z } from "zod";
import dotenv from "dotenv";

dotenv.config();

const DEFAULT_DEV_JWT_SECRET = "super_secret_jwt_key_change_in_production_32chars!";
const DEFAULT_DEV_INTERNAL_SECRET = "groovy_internal_dev_secret_32chars!";

const envSchema = z.object({
  PORT: z.coerce.number().default(4001),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(16).optional(),
  CLIENT_URL: z.string().default("http://localhost:5173"),
  SERVER_INTERNAL_URL: z.string().default("http://localhost:4000"),
  INTERNAL_API_SECRET: z.string().min(16).optional(),
  CDN_BASE_URL: z.string().default("https://pub-d2ff94b6e6924c22875a6799aa101a70.r2.dev"),
  ALLOWED_CDN_ORIGINS: z.string().optional().default(""),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment variables for jam-service:", parsed.error.format());
  process.exit(1);
}

const data = parsed.data;

if (data.NODE_ENV === "production") {
  if (!data.JWT_SECRET || data.JWT_SECRET === DEFAULT_DEV_JWT_SECRET) {
    console.error("❌ JWT_SECRET must be explicitly set to a secure secret in production");
    process.exit(1);
  }
  if (!data.INTERNAL_API_SECRET || data.INTERNAL_API_SECRET === DEFAULT_DEV_INTERNAL_SECRET) {
    console.error("❌ INTERNAL_API_SECRET must be explicitly set in production");
    process.exit(1);
  }
}

const allowedCdnOrigins = Array.from(
  new Set(
    [data.CDN_BASE_URL, ...data.ALLOWED_CDN_ORIGINS.split(",")]
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean)
  )
);

export const config = {
  ...data,
  JWT_SECRET: data.JWT_SECRET || DEFAULT_DEV_JWT_SECRET,
  INTERNAL_API_SECRET: data.INTERNAL_API_SECRET || DEFAULT_DEV_INTERNAL_SECRET,
  SERVER_INTERNAL_URL: data.SERVER_INTERNAL_URL.replace(/\/+$/, ""),
  CDN_BASE_URL: data.CDN_BASE_URL.replace(/\/+$/, ""),
  ALLOWED_CDN_ORIGINS: allowedCdnOrigins,
};
