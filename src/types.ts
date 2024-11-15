export type Status = 'booked' | 'pending';
export type ChangeKind = 'added' | 'modified' | 'removed';

/** A transaction as stored and as returned by the API. Amounts are integer pence. */
export interface Transaction {
  txn_id: string;
  account_id: string;
  status: Status;
  authorised_at: string;
  /** Null while the transaction is pending. Immutable once set. */
  booked_at: string | null;
  amount_pence: number;
  merchant: string;
  category: string;
}

export interface SyncPage {
  added: Transaction[];
  modified: Transaction[];
  removed: string[];
  next_cursor: string | null;
  has_more: boolean;
}

export type Clock = () => Date;
