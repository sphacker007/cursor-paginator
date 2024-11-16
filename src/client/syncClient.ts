import type { SyncPage, Transaction } from '../types.js';

/**
 * Reference consumer of the sync feed. Applying a page is idempotent: entries are upserts or
 * deletes keyed by transaction id, so replaying pages, or an older cursor, converges to the same map.
 */
export class SyncClient {
  readonly transactions = new Map<string, Transaction>();
  cursor: string | null = null;

  apply(page: SyncPage): void {
    for (const t of page.added) this.transactions.set(t.txn_id, t);
    for (const t of page.modified) this.transactions.set(t.txn_id, t);
    for (const id of page.removed) this.transactions.delete(id);
    this.cursor = page.next_cursor;
  }

  /** Fetches and applies one page. Returns whether the server reported more. */
  async pullPage(fetchPage: (cursor: string | null) => Promise<SyncPage>): Promise<boolean> {
    const page = await fetchPage(this.cursor);
    this.apply(page);
    return page.has_more;
  }

  /** Pulls until the server reports no more pages. Returns the number of pages fetched. */
  async pullAll(fetchPage: (cursor: string | null) => Promise<SyncPage>): Promise<number> {
    let pages = 0;
    let more = true;
    while (more) {
      more = await this.pullPage(fetchPage);
      pages += 1;
    }
    return pages;
  }

  totalPence(): number {
    let sum = 0;
    for (const t of this.transactions.values()) sum += t.amount_pence;
    return sum;
  }
}
