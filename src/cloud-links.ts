/** Only provider HTTPS session URLs are safe to hand to another device. */
export function claudeCloudLink(id: string): string | undefined {
  return /^(?:session|cse)_[A-Za-z0-9_-]+$/.test(id) ? `https://claude.ai/code/${id}` : undefined;
}
