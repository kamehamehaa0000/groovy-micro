/**
 * Capitalizes location strings (city, state, country) for user-facing display.
 * Transforms words separated by spaces or hyphens so each begins with an uppercase letter
 * (e.g. "united states" -> "United States", "new york" -> "New York", "saint-tropez" -> "Saint-Tropez").
 */
export function capitalizeLocation(value?: string | null): string {
  if (!value) return ''
  return value
    .toLowerCase()
    .replace(/(?:^|\s|-)\S/g, (char) => char.toUpperCase())
}

/**
 * Joins non-empty location segments into a single capitalized string.
 * Example: formatLocation("new york", "new york", "united states")
 * -> "New York, New York, United States"
 */
export function formatLocation(
  ...parts: (string | null | undefined)[]
): string {
  const filtered = parts
    .map((part) => capitalizeLocation(part?.trim()))
    .filter(Boolean)
  return filtered.length > 0 ? filtered.join(', ') : 'Not set'
}
