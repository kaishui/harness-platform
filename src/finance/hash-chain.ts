import { canonicalize, sha256 } from '../kernel/canonical.js';

/**
 * A tamper-evident provenance chain over the intermediate artifacts of a run.
 *
 * Each link hashes the previous link together with the canonical bytes of the
 * node output, so a report can be traced back to the raw snapshot: recomputing
 * the chain from the stored payloads must reproduce every entry, and changing
 * any one artifact changes every link after it.
 */
export interface HashChainLink {
  readonly seq: number;
  readonly nodeId: string;
  readonly type: string;
  readonly payload: unknown;
  readonly sha256: string;
  readonly previousSha256: string | null;
  readonly chainSha256: string;
}

export class FinanceHashChain {
  private readonly links: HashChainLink[] = [];

  /** Append a node output; returns the new link (and so its content hash). */
  append(nodeId: string, type: string, payload: unknown): HashChainLink {
    const seq = this.links.length + 1;
    const previousSha256 = this.links.length > 0 ? this.chainHash() : null;
    const sha256Value = sha256(canonicalize(payload));
    const chainSha256 = sha256(`${previousSha256 ?? 'genesis'}|${sha256Value}`);
    const link: HashChainLink = {
      seq,
      nodeId,
      type,
      payload,
      sha256: sha256Value,
      previousSha256,
      chainSha256,
    };
    this.links.push(link);
    return link;
  }

  /** Chain digest after the most recent append, or the genesis hash when empty. */
  chainHash(): string {
    return this.links.length > 0 ? (this.links[this.links.length - 1] as HashChainLink).chainSha256 : GENESIS_HASH;
  }

  get length(): number {
    return this.links.length;
  }

  entries(): readonly HashChainLink[] {
    return this.links.map((link) => ({ ...link }));
  }

  /** Recompute the chain from the stored payloads and compare every link. */
  verify(expected: readonly HashChainLink[]): { ok: boolean; brokenAt?: number } {
    let previous: string | null = null;
    for (let i = 0; i < expected.length; i++) {
      const link = expected[i] as HashChainLink;
      if (link.seq !== i + 1) return { ok: false, brokenAt: link.seq };
      if (link.previousSha256 !== previous) return { ok: false, brokenAt: link.seq };
      const digest = sha256(canonicalize(link.payload));
      const chain = sha256(`${previous ?? 'genesis'}|${digest}`);
      if (digest !== link.sha256 || chain !== link.chainSha256) return { ok: false, brokenAt: link.seq };
      previous = chain;
    }
    return { ok: true };
  }
}

/** Well-known hash of the empty chain; used as the anchor of the first link. */
export const GENESIS_HASH = sha256('genesis');
