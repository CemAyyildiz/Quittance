export type WalletErrorCode =
  | 'UserRejected'
  | 'NotInstalled'
  | 'WrongNetwork'
  | 'Locked'
  | 'Unsupported';

export class WalletAdapterError extends Error {
  constructor(
    public readonly code: WalletErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = code;
  }
}

export interface WalletSignOptions {
  networkPassphrase: string;
  address: string;
}

export interface WalletAdapter {
  readonly id: string;
  readonly name: string;
  isAvailable(): Promise<boolean>;
  /** Non-prompting check: does this site already have access to the wallet? */
  isAuthorized?(): Promise<boolean>;
  connect(): Promise<string>;
  getAddress(): Promise<string | null>;
  getNetwork(): Promise<string | null>;
  signTransaction(xdr: string, options: WalletSignOptions): Promise<string>;
  signAuthEntry?(xdr: string, options: WalletSignOptions): Promise<string>;
  onChange(listener: (address: string | null) => void): () => void;
}

export function normalizeWalletError(error: unknown): WalletAdapterError {
  if (error instanceof WalletAdapterError) return error;

  const details =
    error && typeof error === 'object'
      ? (error as { code?: string | number; message?: unknown })
      : {};
  // Freighter reports failures as a plain { message, code } object, not an
  // Error, so read the message from the object before stringifying it.
  const message =
    error instanceof Error
      ? error.message
      : typeof details.message === 'string'
        ? details.message
        : String(error ?? 'Wallet request failed');
  const code = String(details.code ?? '').toLowerCase();
  const normalizedMessage = message.toLowerCase();
  const options = { cause: error };

  if (/reject|cancel|denied/.test(code) || /reject|cancel|denied/.test(normalizedMessage)) {
    return new WalletAdapterError('UserRejected', message, options);
  }
  if (
    /not.?installed|not.?found|no.?extension/.test(code) ||
    /not installed|not detected|extension not found/.test(normalizedMessage)
  ) {
    return new WalletAdapterError('NotInstalled', message, options);
  }
  if (/locked|not.?unlocked/.test(code) || /locked|unlock/.test(normalizedMessage)) {
    return new WalletAdapterError('Locked', message, options);
  }
  if (/network/.test(code) || /network/.test(normalizedMessage)) {
    return new WalletAdapterError('WrongNetwork', message, options);
  }
  return new WalletAdapterError('Unsupported', message, options);
}
