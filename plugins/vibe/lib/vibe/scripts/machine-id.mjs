import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

let localId;

function systemId() {
  if (process.platform === 'darwin') {
    const report = spawnSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 2000 });
    return report.status === 0 ? report.stdout.match(/"IOPlatformUUID"\s*=\s*"([0-9a-f-]+)"/i)?.[1] : null;
  }
  if (process.platform === 'linux') {
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const id = readFileSync(file, 'utf8').trim();
        if (/^[a-f0-9]{32}$/i.test(id) && !/^0+$/.test(id)) return id;
      } catch { /* The system may only provide the D-Bus ID. */ }
    }
  }
  return null;
}

/** A stable, fleet-specific fingerprint of this machine, or null when the OS cannot identify it. */
export function currentMachineId() {
  if (localId !== undefined) return localId;
  const id = systemId()?.replaceAll('-', '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(id ?? '') || /^0+$/.test(id)) return null;
  localId = createHash('sha256').update(`vibe/fleet-machine/v1\0${id}`).digest('hex');
  return localId;
}

/** Check the wire format without accepting a hostname or a raw serial number. */
export function isMachineId(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
