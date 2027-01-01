import {fetchSigningContext, listDeviceKeys} from '@momo/core/features/auth/deviceKeys';
import {PANE_STOP_MS, type RunningPane} from '@momo/core/features/projects/panes';
import type {HumanSignatureRequest, JsonRequest} from '@momo/core/lib/api';

import {bytesToBase64} from '../../deviceKey/base64';
import {deriveDeviceKeyView, readLocalDeviceKey} from '../../deviceKey/enrollment';
import {signWithDeviceKey} from '../../deviceKey/native';
import {hex, sha256, utf8} from '../../deviceKey/sha256';

// ADR-0250 D9. Use the same request id for the signed body and the POST.
// Stopping never requires a signature (ADR-0146 D-8), so a phone whose key cannot
// sign (none, not approved, Face ID off) stops as the web does. A signature the
// person cancelled or that failed is not retried as an unsigned request.
export async function phoneStopSignature(
  ws: string, me: string, pane: RunningPane, clientRequestId: string,
  clock: {serverTimeMs?: number; readAt: number}, ask: JsonRequest, reason: string,
): Promise<HumanSignatureRequest | undefined> {
  const local = await readLocalDeviceKey();
  if (!local.publicKey) return;
  const rows = await listDeviceKeys(ws, ask);
  const view = deriveDeviceKeyView({local, rows, localError: undefined, rowsError: undefined});
  if (view.kind !== 'approved' || view.biometryOff) return;
  if (clock.serverTimeMs === undefined || !pane.hostId) return;
  const {instanceId} = await fetchSigningContext(ws, ask);
  const deviceKeyId = view.row.id.toLowerCase();
  const nonce = crypto.randomUUID();
  const issuedAtMs = clock.serverTimeMs + Math.max(0, Math.floor(performance.now() - clock.readAt));
  const expiresAtMs = issuedAtMs + PANE_STOP_MS;
  const ids = [ws, pane.projectId ?? '-', me, me, deviceKeyId, pane.hostId, pane.id, pane.generation];
  const payload = [
    'momo.human.pane.v1', instanceId, ...ids.map(id => id.toLowerCase()), 'stop', '-', '-', nonce,
    issuedAtMs, expiresAtMs, hex(sha256(utf8(JSON.stringify({clientRequestId})))),
  ].join('\n');
  const signature = bytesToBase64(await signWithDeviceKey(utf8(payload), reason));
  return {deviceKeyId, nonce, issuedAtMs, expiresAtMs, signature};
}
