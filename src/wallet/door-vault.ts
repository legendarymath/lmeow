// The door's vault address of each network (docs/SPEC.md 13.3 and 13.8).
// Empty means the wallet does not know it yet. Then it refuses every payment into the door.
// The owner fills in main at launch, with the same address as vaultAddress in website/config.js.
// Write it in small letters with no space. With any other value the wallet does not start.
import type { NetworkName } from '../core/index.ts';

export const DOOR_VAULT: Record<NetworkName, string> = {
  main: '',
  testnet: '',
  regtest: '',
};
