// The door's vault address of each network (docs/SPEC.md 13.3 and 13.8).
// Empty means the wallet does not know it yet. Then it refuses every payment into the door.
// The owner fills in main at launch, with the same address as vaultAddress in website/config.js.
// Filled in on 2026-12-24 from the owner's door-public.txt, the vault key made that day.
// Write it in small letters with no space. With any other value the wallet does not start.
import type { NetworkName } from '../core/index.ts';

export const DOOR_VAULT: Record<NetworkName, string> = {
  main: 'lmeow1qp875gzjanw2sj3kd3d00xrmk8mymqp2szgwrgt59sw4m89xlm5p2epnj7d',
  testnet: '',
  regtest: '',
};
