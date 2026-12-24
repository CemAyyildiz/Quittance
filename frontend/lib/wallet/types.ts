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
  connect(): Promise<string>;
  getAddress(): Promise<string | null>;
  getNetwork(): Promise<string | null>;
  signTransaction(xdr: string, options: WalletSignOptions): Promise<string>;
  signAuthEntry?(xdr: string, options: WalletSignOptions): Promise<string>;
  onChange(listener: (address: string | null) => void): () => void;
}

export function normalizeWalletError(error: unknown): WalletAdapterError {
  const message = error instanceof Error ? error.message : String(error ?? 'Wallet request failed');
  const details = error && typeof error === 'object'
    ? error as { code?: string | number; message?: string }
    : {};
  const code = String(details.code ?? '').toLowerCase();
  const normalizedMessage = message.toLowerCase();

  if (/reject|cancel|denied/.test(code) || /reject|cancel|denied/.test(normalizedMessage)) {
    return new WalletAdapterError('UserRejected', message, { cause: error });
  }
  if (/not.?installed|not.?found|no.?extension/.test(code) || /not installed|not detected|extension not found/.test(normalizedMessage)) {
    return new WalletAdapterError('NotInstalled', message, { cause: error });
  }
  if (/locked|not.?unlocked/.test(code) || /locked|unlock/.test(normalizedMessage)) {
    return new WalletAdapterError('Locked', message, { cause: error });
  }
  if (/network/.test(code) || /network/.test(normalizedMessage)) {
    return new WalletAdapterError('WrongNetwork', message, { cause: error });
  }
  return new WalletAdapterError('Unsupported', message, { cause: error });
}
