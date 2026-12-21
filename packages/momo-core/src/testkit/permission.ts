/** Apply each response to the same subject and read whether access is still open. */
export async function runPermissionLossScenario(
  denial: 403 | 404,
  respondAndReadAccess: (status: 200 | 403 | 404 | 500) => boolean | Promise<boolean>,
): Promise<void> {
  for (const status of [200, denial, 500] as const) {
    const allowed = await respondAndReadAccess(status);
    if (allowed !== (status === 200)) {
      throw new Error(`Expected access to be ${status === 200 ? 'open' : 'closed'} after ${status}`);
    }
  }
}
