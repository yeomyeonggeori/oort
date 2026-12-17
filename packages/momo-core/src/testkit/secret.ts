/** Assemble a mixed alphanumeric key at runtime so source scans see only short fragments. */
export function makeFakeSecret(prefix: string): string {
  return [prefix, 'aB3xK9mQ', '2vL7nR4t', 'Y8wZ1cD5', 'fG6hJ0pS'].join('');
}

/** Pass a string map or Object.entries(snapshot). Never print the matching key or value. */
export function assertSecretAbsent(entries: Iterable<readonly [string, string]>, secret: string): void {
  if (!secret) throw new Error('Expected a nonempty secret');
  for (const [key, value] of entries) {
    if (key.includes(secret) || value.includes(secret)) {
      throw new Error('Secret retained in storage');
    }
  }
}
