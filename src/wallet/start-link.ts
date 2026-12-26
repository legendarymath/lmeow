import { PAY_OFFER_MAX } from './server.ts';

// A start from a pay link. The door page's button opens a link of the type "lmeow:", and Windows then starts the
// packed wallet with that link as an argument.
// Any page, document or program can make Windows do that with a link of its choosing, and some of them pass a quote
// on as it is, so more arguments can stand beside the link. A start with a link therefore reads no other argument at
// all. Network, node, wallet file and vault are those of a start with no arguments.

const LINK = /^lmeow:/i;

export interface Start {
  // This start came from a link.
  linked: boolean;
  // The text after "lmeow:", the same text that follows "#" in the wallet's web link. It is untrusted, and the
  // program's own check of an offer still has to take it. null when there is no link or its text is too long.
  offer: string | null;
  // The arguments that count. None with a link.
  args: string[];
}

// argv is what stands after the program's name. From source there is no link start.
export function readStart(argv: readonly string[], packed: boolean): Start {
  const link = packed ? argv.find((a) => LINK.test(a)) : undefined;
  if (link === undefined) return { linked: false, offer: null, args: [...argv] };
  const from = link.indexOf(':') + 1;
  return { linked: true, offer: link.length - from > PAY_OFFER_MAX ? null : link.slice(from), args: [] };
}
