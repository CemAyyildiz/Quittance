'use client';

import { t } from '@/lib/i18n/format';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { invoiceApi } from '@/lib/api';
import {
  loadSellerSettings,
  saveSellerSettings,
  sellerAssetId,
  type SellerAsset,
  type SellerProfile,
} from '@/lib/sellerSettings';
import { getActingFor, subscribeSellerSession, useSellerSession } from '@/lib/seller-session';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { STELLAR_ASSETS, getAssetByCode } from '@/lib/assets';
import { checkAssetReadiness } from '@/lib/stellar';
import {
  useConfiguredNetwork,
  useNetworkMismatch,
  useWalletAddress,
  useWalletNetwork,
} from '@/lib/store';
import { MAX_MEMO_BYTES, getUtf8ByteLength, isValidEmail } from '@/lib/utils';
import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';
import AssetLogo from './AssetLogo';
import { parseAmount } from '@/lib/amountParse';
import { amountToStroops } from '@/lib/formatStroops';
import {
  DEFAULT_ESCROW_HOLD_SECS,
  createEscrowInvoice,
  escrowContractId,
  escrowInvoiceKey,
  escrowTokenAddress,
} from '@/lib/escrow';

interface InvoiceFormProps {
  onSuccess?: (invoice: any) => void;
  userWallet?: string;
}

const amountErrorId = 'amount-error';
const STROOP_AMOUNT_ERROR = 'Amount can have at most 7 decimal places (1 stroop = 0.0000001)';
const draftStoragePrefix = 'quittance:invoice-draft:';
const rememberedAssetStorageKey = 'quittance:last-invoiced-asset';

/** Whether a raw amount string carries more than seven decimal places. */
function hasTooManyDecimals(value: string): boolean {
  const normalized = value.trim().replace(',', '.');
  const fraction = normalized.split('.')[1] ?? '';
  return fraction.length > 7;
}

/** Whether the value resolves to an absolute instant after now. */
function isFutureExpiry(value: string): boolean {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > Date.now();
}

interface InvoiceDraft {
  amount: string;
  description: string;
  customerName: string;
}

interface RememberedInvoiceAsset {
  assetCode: string;
  assetIssuer: string | null;
}

function discardRememberedAsset(): boolean {
  try {
    window.localStorage.removeItem(rememberedAssetStorageKey);
    return true;
  } catch (error) {
    console.warn('Could not clear remembered invoice asset:', error);
    return false;
  }
}

function readRememberedAsset(): string | null {
  if (typeof window === 'undefined') return null;

  let raw: string | null;
  try {
    raw = window.localStorage.getItem(rememberedAssetStorageKey);
  } catch (error) {
    console.warn('Could not read remembered invoice asset:', error);
    return null;
  }
  if (!raw) return null;

  try {
    const stored = JSON.parse(raw) as Partial<RememberedInvoiceAsset> | null;
    const asset =
      stored && typeof stored.assetCode === 'string'
        ? getAssetByCode(stored.assetCode)
        : undefined;
    const issuerIsValid = asset?.issuer
      ? typeof stored?.assetIssuer === 'string' &&
        StrKey.isValidEd25519PublicKey(stored.assetIssuer) &&
        stored.assetIssuer === asset.issuer
      : stored?.assetIssuer == null;

    if (!asset || !issuerIsValid) {
      discardRememberedAsset();
      return null;
    }

    return asset.code;
  } catch (error) {
    console.warn('Discarding invalid remembered invoice asset:', error);
    discardRememberedAsset();
    return null;
  }
}

const memoCounterId = 'memo-counter';
const memoErrorId = 'memo-error';
const MAX_LINE_ITEMS = 20;

type InvoiceLineInput = {
  label: string;
  quantity: string;
  unitPrice: string;
};

function roundStellarAmount(value: number): number {
  return Math.round((value + Number.EPSILON) * 10_000_000) / 10_000_000;
}

/** One fresh key per submit attempt, sent as the Idempotency-Key header. */
function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export default function InvoiceForm({ onSuccess, userWallet: userWalletProp }: InvoiceFormProps) {
  // Default to the single wallet store's address (#1264); an explicit prop
  // still wins for callers/tests that pin the seller account.
  const storeWalletAddress = useWalletAddress();
  const userWallet = userWalletProp ?? storeWalletAddress ?? undefined;
  const amountInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const memoInput = useRef<HTMLInputElement>(null);
  const [submitError, setSubmitError] = useState('');
  const [memoSubmitted, setMemoSubmitted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [draftReadyFor, setDraftReadyFor] = useState<string | null>(null);
  // `loading` only disables the button after a re-render, so a fast double
  // click could start two requests; this ref blocks re-entry synchronously.
  const submittingRef = useRef(false);
  const [amount, setAmount] = useState('');
  const [rememberedAssetCode, setRememberedAssetCode] = useState<string | null>(null);
  const [lineItems, setLineItems] = useState<InvoiceLineInput[]>([
    { label: '', quantity: '1', unitPrice: '' },
  ]);
  const [assetChoice, setAssetCode] = useState('XLM');
  const [sellerSettings, setSellerSettings] = useState<SellerProfile | null>(null);
  const appliedSellerProfile = useRef<SellerProfile | null>(null);
  // Saved seller settings need the seller session; reload them when it changes.
  const { session: sellerSession } = useSellerSession(userWallet);
  const sellerSessionToken = sellerSession?.token;
  // A delegate acting for a seller (issue #1209) creates the invoice for that
  // seller; the backend checks the delegate's role.
  const actingFor = useSyncExternalStore(subscribeSellerSession, getActingFor, () => null);
  const payee = actingFor ?? userWallet;
  const [sponsorshipEnabled, setSponsorshipEnabled] = useState(false);
  const [description, setDescription] = useState('');
  const [memo, setMemo] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [sellerName, setSellerName] = useState('');
  const [muxedAddress, setMuxedAddress] = useState('');
  const [muxedAddressError, setMuxedAddressError] = useState('');
  const [trustlineWarning, setTrustlineWarning] = useState<string | null>(null);
  const [serverWarning, setServerWarning] = useState<string | null>(null);
  const [acknowledgedWarning, setAcknowledgedWarning] = useState(false);
  const [feeSponsorshipEnabled, setFeeSponsorshipEnabled] = useState(false);
  const [amountError, setAmountError] = useState('');
  const [emailError, setEmailError] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [expiryError, setExpiryError] = useState('');
  const [settlementMode, setSettlementMode] = useState<'classic' | 'escrow'>('classic');
  const [holdDays, setHoldDays] = useState(String(DEFAULT_ESCROW_HOLD_SECS / 86400));
  const [pendingEscrowConfirm, setPendingEscrowConfirm] = useState<{
    invoiceId: string;
    txHash: string;
  } | null>(null);
  const walletNetwork = useWalletNetwork();
  const networkMismatch = useNetworkMismatch();
  const configuredNetwork = useConfiguredNetwork();
  // The preset credit assets use testnet issuers.
  const presetAssets = configuredNetwork === 'PUBLIC' ? STELLAR_ASSETS.filter((asset) => !asset.issuer) : STELLAR_ASSETS;

  useEffect(() => {
    const storedAssetCode = configuredNetwork === 'TESTNET' ? readRememberedAsset() : null;
    setAssetCode(storedAssetCode ?? 'XLM');
    setRememberedAssetCode(storedAssetCode);
  }, [configuredNetwork]);

  // Seller settings (#1269) replace the browser's remembered asset: the
  // default asset, accepted assets, expiry, name and muxed address.
  useEffect(() => {
    setSellerSettings(null);
    const previous = appliedSellerProfile.current;
    if (previous) {
      setSellerName((old) => (old === previous.displayName ? '' : old));
      setMuxedAddress((old) => (old === previous.preferredMuxedAddress ? '' : old));
      setAssetCode((old) => (old === sellerAssetId(previous.defaultAsset) ? (readRememberedAsset() ?? 'XLM') : old));
      appliedSellerProfile.current = null;
    }
    if (!payee) return;
    let current = true;
    void loadSellerSettings(payee).then(async (result) => {
      if (!result || !current) return;
      let profile = result.profile;
      if (!result.hasProfile) {
        // No saved settings: import the browser's remembered asset once, or
        // keep the form's usual behaviour.
        const remembered = configuredNetwork === 'TESTNET' ? readRememberedAsset() : null;
        const legacy = remembered ? getAssetByCode(remembered) : undefined;
        // Only the owner saves settings, never a delegate.
        if (!legacy || actingFor) return;
        const migrated = await saveSellerSettings(payee, {
          ...profile,
          defaultAsset: { code: legacy.code, issuer: legacy.issuer },
        });
        profile = migrated.profile;
      }
      if (!current) return;
      discardRememberedAsset();
      setRememberedAssetCode(null);
      appliedSellerProfile.current = profile;
      setSellerSettings(profile);
      setAssetCode(sellerAssetId(profile.defaultAsset));
      setSellerName((old) => old || profile.displayName);
      setMuxedAddress((old) => old || profile.preferredMuxedAddress || '');
    }).catch(() => undefined);
    return () => {
      current = false;
    };
  }, [payee, actingFor, configuredNetwork, sellerSessionToken]);

  const assetOptions: SellerAsset[] = sellerSettings
    ? (sellerSettings.acceptedAssets.length
      ? sellerSettings.acceptedAssets
      : [...new Map([sellerSettings.defaultAsset, ...presetAssets].map((asset) => [sellerAssetId(asset), asset])).values()])
    : presetAssets;
  // Show CODE:ISSUER only where two accepted assets share a code.
  const sharedCodes = new Set(
    assetOptions.map((asset) => asset.code).filter((code, index, codes) => codes.indexOf(code) !== index),
  );
  const assetLabel = (asset: SellerAsset) => (sharedCodes.has(asset.code) ? sellerAssetId(asset) : asset.code);
  const selectedAsset = assetOptions.find((asset) => (sellerSettings ? sellerAssetId(asset) : asset.code) === assetChoice);
  const assetCode = selectedAsset?.code ?? assetChoice;
  const memoBytes = getUtf8ByteLength(memo);
  const memoTooLong = memoBytes > MAX_MEMO_BYTES;
  const lineItemValues = lineItems.map((line) => {
    const quantity = Number(line.quantity);
    const unitPrice = Number(line.unitPrice);
    return {
      label: line.label.trim(),
      quantity,
      unitPrice,
      lineAmount:
        quantity > 0 && unitPrice > 0
          ? roundStellarAmount(quantity * unitPrice)
          : 0,
    };
  });
  const calculatedAmount = roundStellarAmount(
    lineItemValues.reduce((sum, line) => sum + line.lineAmount, 0),
  );
  const invalidLines = lineItemValues.some(
    (line) =>
      !Number.isFinite(line.quantity) ||
      line.quantity <= 0 ||
      !Number.isFinite(line.unitPrice) ||
      line.unitPrice <= 0 ||
      String(line.quantity).split('.')[1]?.length > 7 ||
      String(line.unitPrice).split('.')[1]?.length > 7,
  );

  useEffect(() => {
    // In-progress form state belongs to the previous account: reset it all
    // on an account switch (the draft fields are reloaded per-account
    // below; seller settings reload in their own effect).
    setLineItems([{ label: '', quantity: '1', unitPrice: '' }]);
    setMemo('');
    setCustomerEmail('');
    setSellerName('');
    setMuxedAddress('');
    setMuxedAddressError('');
    setExpiresAt('');
    setExpiryError('');
    setAmountError('');
    setEmailError('');
    setSubmitError('');
    setMemoSubmitted(false);
    setServerWarning(null);
    setAcknowledgedWarning(false);
    setTrustlineWarning(null);
    setSponsorshipEnabled(false);
    setFeeSponsorshipEnabled(false);
    setDraftReadyFor(null);
    if (!userWallet || typeof window === 'undefined') {
      setAmount('');
      setDescription('');
      setCustomerName('');
      return;
    }

    const storageKey = `${draftStoragePrefix}${userWallet}`;
    try {
      const rawDraft = window.localStorage.getItem(storageKey);
      if (rawDraft) {
        const draft = JSON.parse(rawDraft) as Partial<InvoiceDraft>;
        setAmount(typeof draft.amount === 'string' ? draft.amount : '');
        setLineItems([
          {
            label: '',
            quantity: '1',
            unitPrice: typeof draft.amount === 'string' ? draft.amount : '',
          },
        ]);
        setDescription(typeof draft.description === 'string' ? draft.description : '');
        setCustomerName(typeof draft.customerName === 'string' ? draft.customerName : '');
      } else {
        setAmount('');
        setDescription('');
        setCustomerName('');
      }
    } catch {
      setAmount('');
      setDescription('');
      setCustomerName('');
    }
    setDraftReadyFor(userWallet);
  }, [userWallet]);

  useEffect(() => {
    if (!userWallet || draftReadyFor !== userWallet || typeof window === 'undefined') return;
    const draft: InvoiceDraft = { amount, description, customerName };
    try {
      window.localStorage.setItem(`${draftStoragePrefix}${userWallet}`, JSON.stringify(draft));
    } catch {
      // Draft persistence is best effort and must never block invoice creation.
    }
  }, [amount, description, customerName, draftReadyFor, userWallet]);

  useEffect(() => {
    setTrustlineWarning(null);
    setServerWarning(null);
    setAcknowledgedWarning(false);
    const asset = selectedAsset;
    if (!payee || !asset?.issuer) return;
    let cancelled = false;
    checkAssetReadiness(payee, asset.code, asset.issuer)
      .then((readiness) => {
        if (!cancelled && readiness === 'no-trustline') {
          setTrustlineWarning(
            `Your wallet has no ${asset.code} trustline yet, so it cannot receive ${asset.code}. Add the asset in your selected wallet before sharing this invoice.`
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [payee, selectedAsset?.code, selectedAsset?.issuer]);

  const handleAmountChange = (value: string) => {
    setAmount(value);
    setLineItems((current) =>
      current.map((line, index) =>
        index === 0 ? { ...line, unitPrice: value } : line,
      ),
    );
    if (hasTooManyDecimals(value)) {
      setAmountError('Amount can have at most 7 decimal places');
    } else if (value && (isNaN(parseFloat(value)) || parseFloat(value) <= 0)) {
      setAmountError('Amount must be greater than 0');
    } else if (value && amountToStroops(value) === undefined) {
      setAmountError(STROOP_AMOUNT_ERROR);
    } else {
      setAmountError('');
    }
  };

  const handleExpiryChange = (value: string) => {
    setExpiresAt(value);
    if (value && !isFutureExpiry(value)) {
      setExpiryError('Expiry must be in the future');
    } else {
      setExpiryError('');
    }
  };

  const updateLineItem = (
    index: number,
    field: keyof InvoiceLineInput,
    value: string,
  ) => {
    setLineItems((current) =>
      current.map((line, lineIndex) =>
        lineIndex === index ? { ...line, [field]: value } : line,
      ),
    );
    if (index === 0 && field === 'unitPrice') {
      setAmount(value);
    }
  };

  const addLineItem = () => {
    if (lineItems.length >= MAX_LINE_ITEMS) return;
    setLineItems((current) => [
      ...current,
      { label: '', quantity: '1', unitPrice: '' },
    ]);
  };

  const removeLineItem = (index: number) => {
    setLineItems((current) => {
      const next = current.filter((_, lineIndex) => lineIndex !== index);
      if (next.length === 0) return [{ label: '', quantity: '1', unitPrice: '' }];
      if (index === 0) setAmount(next[0].unitPrice);
      return next;
    });
  };

  const handleEmailChange = (value: string) => {
    setCustomerEmail(value);
    if (value && !isValidEmail(value)) {
      setEmailError('Enter a valid email address');
    } else {
      setEmailError('');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError('');

    if (submittingRef.current) {
      return;
    }

    if (!userWallet) {
      setSubmitError('Connect your wallet first');
      toast.error(t('ui.connect.your.wallet.first.2a6654'));
      return;
    }

    const enteredMuxedAddress = muxedAddress.trim();
    if (enteredMuxedAddress) {
      if (!StrKey.isValidMed25519PublicKey(enteredMuxedAddress)) {
        setMuxedAddressError('Enter a valid Stellar muxed address');
        return;
      }
      if (extractBaseAddress(enteredMuxedAddress) !== payee) {
        setMuxedAddressError('The muxed address must belong to your connected wallet');
        return;
      }
    }
    setMuxedAddressError('');

    const chosenAsset = selectedAsset;
    if (!chosenAsset) {
      setSubmitError('Select a supported asset');
      return;
    }

    const amountNum = parseFloat(amount);
    if (!amount || amountNum <= 0 || !Number.isFinite(amountNum)) {
      setAmountError('Enter a valid amount');
      amountInput.current?.focus();
      return;
    }
    if (hasTooManyDecimals(amount)) {
      setAmountError('Amount can have at most 7 decimal places');
      amountInput.current?.focus();
      return;
    }
    setAmountError('');

    const expiryValue = expiresAt.trim();
    const expiryMs = expiryValue ? Date.parse(expiryValue) : undefined;
    if (expiryValue && (expiryMs === undefined || !isFutureExpiry(expiryValue))) {
      setExpiryError('Expiry must be in the future');
      return;
    }
    setExpiryError('');

    if (memoTooLong) {
      setMemoSubmitted(true);
      memoInput.current?.focus();
      toast.error(`Memo must be at most ${MAX_MEMO_BYTES} bytes`);
      return;
    }

    if (customerEmail.trim() && !isValidEmail(customerEmail.trim())) {
      setEmailError('Enter a valid client email');
      emailInput.current?.focus();
      return;
    }
    setEmailError('');

    const muxedDestination = muxedAddress.trim();
    if (
      muxedDestination &&
      (!StrKey.isValidMed25519PublicKey(muxedDestination) ||
        extractBaseAddress(muxedDestination) !== payee)
    ) {
      setMuxedAddressError('Enter a valid M address for your connected wallet');
      return;
    }
    setMuxedAddressError('');

    let escrowConfig: { contractId: string; tokenAddress: string; holdSecs: number } | undefined;
    if (settlementMode === 'escrow') {
      const parsedHoldDays = Number(holdDays);
      if (!Number.isFinite(parsedHoldDays) || parsedHoldDays < 0) {
        setSubmitError('Enter a valid hold period in days');
        return;
      }
      try {
        const configInvoice = {
          id: 'pending',
          amount: amountNum,
          assetCode,
          assetIssuer: chosenAsset.issuer,
        };
        escrowConfig = {
          contractId: escrowContractId(configInvoice),
          tokenAddress: escrowTokenAddress(configInvoice),
          holdSecs: Math.round(parsedHoldDays * 86400),
        };
      } catch (error: any) {
        setSubmitError(error?.message || 'Escrow is not configured');
        toast.error(error?.message || 'Escrow is not configured');
        return;
      }
    }

    submittingRef.current = true;
    setLoading(true);
    const idempotencyKey = newIdempotencyKey();
    try {
      const submittedLineItems = lineItems.map((line) => ({
        label: line.label.trim() || description.trim() || 'Item',
        quantity: Number(line.quantity),
        unitPrice: Number(line.unitPrice),
      }));
      const result = await invoiceApi.create({
        amount: amountNum,
        lineItems: submittedLineItems,
        assetCode: assetCode,
        assetIssuer: chosenAsset.issuer,
        ...(chosenAsset.issuer && sponsorshipEnabled ? { sponsorshipEnabled: true } : {}),
        expiresInDays: sellerSettings?.defaultExpiryDays ?? 7,
        ...(expiryMs !== undefined && expiryValue
          ? { expiresAt: new Date(expiryMs).toISOString() }
          : {}),
        sellerPublicKey: enteredMuxedAddress || payee!,
        sellerName: sellerName.trim() || undefined,
        description: description || undefined,
        memo: memo || undefined,
        customerName: customerName.trim() || undefined,
        customerEmail: customerEmail.trim() || undefined,
        ...(feeSponsorshipEnabled ? { feeSponsorshipEnabled: true } : {}),
        ...(escrowConfig
          ? {
              settlement: 'escrow' as const,
              holdSecs: escrowConfig.holdSecs,
            }
          : {}),
        ...(acknowledgedWarning ? { acknowledgeNoTrustline: true } : {}),
      }, { idempotencyKey });

      const created = result.data.invoice;
      let successResult: any = result.data;
      if (escrowConfig) {
        const key = escrowInvoiceKey({
          ...created,
          escrowContractId: escrowConfig.contractId,
          tokenContractAddress: escrowConfig.tokenAddress,
          holdSecs: escrowConfig.holdSecs,
        });
        const escrowInvoice = {
          ...created,
          escrowContractId: escrowConfig.contractId,
          tokenContractAddress: escrowConfig.tokenAddress,
          escrowInvoiceKey: key,
          holdSecs: escrowConfig.holdSecs,
        };
        let createHash: string;
        try {
          const submitted = await createEscrowInvoice(escrowInvoice, userWallet);
          createHash = submitted.hash;
        } catch (escrowError: any) {
          const message = escrowError?.message || 'The escrow contract call could not be submitted';
          setSubmitError(`Invoice created, but escrow setup failed: ${message}. Open the invoice to retry setup before sharing it.`);
          toast.error('Invoice created, but escrow setup failed');
          onSuccess?.({
            ...result.data,
            invoice: { ...escrowInvoice, createHashFailed: true },
          });
          return;
        }
        try {
          const confirmed = await invoiceApi.confirmEscrow(created.id, {
            sellerPublicKey: userWallet,
            txHash: createHash,
          });
          successResult = {
            ...successResult,
            invoice: confirmed.data,
          };
        } catch (confirmError: any) {
          const message = confirmError?.response?.data?.error || confirmError?.message || 'Could not record escrow creation';
          setPendingEscrowConfirm({
            invoiceId: created.id,
            txHash: createHash,
          });
          setSubmitError(
            `Escrow creation ${createHash} was confirmed on-chain, but the API could not record it: ${message}. Retry confirmation before the payer can pay.`,
          );
          toast.error('Escrow setup confirmed on-chain but not recorded. Retry confirmation.');
          return;
        }
      }


      // With saved seller settings the default asset lives there instead.
      if (!sellerSettings) {
        try {
          window.localStorage.setItem(
            rememberedAssetStorageKey,
            JSON.stringify({
              assetCode: chosenAsset.code,
              assetIssuer: chosenAsset.issuer ?? null,
            }),
          );
          setRememberedAssetCode(chosenAsset.code);
        } catch (error) {
          console.warn('Could not remember invoice asset:', error);
          toast.warning(t('ui.invoice.created.but.this.asset.could.not.be.reme.8960ee'));
        }
      }

      toast.success(t('ui.invoice.created.d0a024'));
      onSuccess?.(successResult);
      try {
        if (typeof window !== 'undefined' && userWallet) {
          window.localStorage.removeItem(`${draftStoragePrefix}${userWallet}`);
        }
      } catch {
        // Draft cleanup is best effort after a successful create.
      }
      setAmount('');
      setLineItems([{ label: '', quantity: '1', unitPrice: '' }]);
      setDescription('');
      setMemo('');
      setCustomerName('');
      setCustomerEmail('');
      setSellerName('');
      setMuxedAddress('');
      setMuxedAddressError('');
      setFeeSponsorshipEnabled(false);
      setAmountError('');
      setEmailError('');
      setMuxedAddressError('');
      setExpiryError('');
      setMemoSubmitted(false);
    } catch (error: any) {
      const data = error.response?.data;
      if (data?.code === 'SELLER_TRUSTLINE_WARNING' && typeof data.warning === 'string') {
        // The seller can acknowledge the missing trustline and retry.
        setServerWarning(data.warning);
      } else {
        const message = data?.error || 'Failed to create invoice';
        setSubmitError(message);
        toast.error(message);
      }
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  const retryEscrowConfirmation = async () => {
    if (!pendingEscrowConfirm || !userWallet || submittingRef.current) return;
    submittingRef.current = true;
    setLoading(true);
    try {
      const confirmed = await invoiceApi.confirmEscrow(pendingEscrowConfirm.invoiceId, {
        sellerPublicKey: userWallet,
        txHash: pendingEscrowConfirm.txHash,
      });
      setPendingEscrowConfirm(null);
      setSubmitError('');
      toast.success('Escrow setup recorded');
      onSuccess?.(confirmed.data);
    } catch (error: any) {
      const message = error?.response?.data?.error || error?.message || 'Could not record escrow creation';
      setSubmitError(`Escrow creation ${pendingEscrowConfirm.txHash} is confirmed on-chain, but the API could not record it: ${message}. Retry confirmation before the payer can pay.`);
      toast.error('Could not record escrow setup');
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  const clearRememberedAsset = () => {
    if (!discardRememberedAsset()) {
      toast.error(t('ui.could.not.clear.the.remembered.asset.from.this.b.345425'));
      return;
    }
    setRememberedAssetCode(null);
    setAssetCode(sellerSettings ? sellerAssetId(sellerSettings.defaultAsset) : 'XLM');
  };

  return (
    <form noValidate onSubmit={handleSubmit} className="space-y-4">
      {userWallet && networkMismatch && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          Network mismatch: Freighter is on {walletNetwork}, but the API is configured for {configuredNetwork}.
        </p>
      )}
      {submitError && <p role="alert" className="text-sm text-red-600">{submitError}</p>}
      {actingFor && (
        <p className="text-sm text-gray-700" data-testid="acting-for-notice">
          {t('delegation.creatingFor', { account: `${actingFor.slice(0, 6)}…${actingFor.slice(-4)}` })}
        </p>
      )}
      {pendingEscrowConfirm && (
        <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 text-sm text-amber-900">
          <p className="font-semibold">{t('ui.escrow.form.pendingTitle')}</p>
          <code className="block break-all text-xs font-mono bg-white border rounded p-2">{pendingEscrowConfirm.txHash}</code>
          <button
            type="button"
            className="btn btn-primary w-full"
            disabled={loading}
            onClick={() => void retryEscrowConfirmation()}
          >
            {loading ? t('ui.escrow.form.retrying') : t('ui.escrow.form.retryConfirm')}
          </button>
        </div>
      )}
      <div>
        <label className="label" htmlFor="invoice-settlement">{t('ui.escrow.form.settlement')}</label>
        <select
          id="invoice-settlement"
          value={settlementMode}
          onChange={(e) => setSettlementMode(e.target.value === 'escrow' ? 'escrow' : 'classic')}
          className="input text-sm"
        >
          <option value="classic">{t('ui.escrow.form.standard')}</option>
          <option value="escrow">{t('ui.escrow.form.escrow')}</option>
        </select>
        {settlementMode === 'escrow' && (
          <div className="mt-3">
            <label className="label" htmlFor="invoice-hold-days">{t('ui.escrow.form.holdDays')}</label>
            <input
              id="invoice-hold-days"
              type="number"
              min="0"
              step="1"
              className="input text-sm"
              value={holdDays}
              onChange={(e) => setHoldDays(e.target.value)}
            />
            <p className="text-xs text-gray-500 mt-1">
              {t('ui.escrow.form.holdHint')}
            </p>
          </div>
        )}
      </div>
      <div>
        <label className="label" htmlFor="invoice-amount">{t('ui.invoice.amount.000471')}</label>
        <div className="flex gap-3 flex-col sm:flex-row sm:items-end">
          <input
            id="invoice-amount"
            ref={amountInput}
            type="number"
            step="0.0000001"
            min="0.0000001"
            required
            className={`input text-sm font-semibold ${amountError ? 'border-red-500' : ''}`}
            placeholder="10.00"
            value={amount}
            onChange={(e) => handleAmountChange(e.target.value)}
            aria-invalid={Boolean(amountError)}
            aria-describedby={amountError ? amountErrorId : undefined}
          />
          <div className="relative">
            <label className="label" htmlFor="invoice-asset">{t('ui.asset.4426af')}</label>
            <select
              id="invoice-asset"
              value={assetChoice}
              onChange={(e) => setAssetCode(e.target.value)}
              className="input w-full sm:w-40 text-sm font-semibold ps-12 pe-3 appearance-none cursor-pointer"
            >
              {assetOptions.map((asset) => (
                <option key={sellerAssetId(asset)} value={sellerSettings ? sellerAssetId(asset) : asset.code}>
                  {assetLabel(asset)}
                </option>
              ))}
            </select>
            <div className="absolute left-3 bottom-3 pointer-events-none">
              <AssetLogo code={assetCode} size={24} showName={false} />
            </div>
            {rememberedAssetCode && (
              <button
                type="button"
                onClick={clearRememberedAsset}
                className="mt-1 block text-xs text-cyan-700 underline underline-offset-2"
              >
                {t('ui.clear.remembered.asset.346c05')}
              </button>
            )}
          </div>
        </div>
        {amountError && (
          <p id={amountErrorId} role="alert" className="text-sm text-red-600 mt-1">
            {amountError}
          </p>
        )}
        {selectedAsset?.issuer && (
          <label className="flex items-center gap-2 text-sm mt-3">
            <input type="checkbox" checked={sponsorshipEnabled} onChange={(event) => setSponsorshipEnabled(event.target.checked)} />
            {t('sponsor.invoiceOption')}
          </label>
        )}
        {selectedAsset?.issuer && (
          <div className="text-xs text-gray-500 mt-2 break-all">
            <p>
              {selectedAsset.code} payments require a {selectedAsset.code} trustline in the
              payer&apos;s Freighter wallet (testnet issuer {selectedAsset.issuer}). XLM needs no
              setup.
            </p>
            {trustlineWarning && (
              <p className="text-amber-600 font-semibold mt-1">{trustlineWarning}</p>
            )}
          </div>
        )}
        {serverWarning && (
          <div
            className="mt-3 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
            role="alert"
          >
            <p className="font-semibold">Seller account is not ready to receive {assetCode}</p>
            <p className="mt-1 break-all">{serverWarning}</p>
            <label className="mt-2 flex items-start gap-2 font-medium">
              <input
                type="checkbox"
                checked={acknowledgedWarning}
                onChange={(e) => setAcknowledgedWarning(e.target.checked)}
                aria-label={`I understand the seller has no ${assetCode} trustline`}
              />
              <span>{t('ui.i.understand.and.want.to.create.the.invoice.anyw.000e41')}</span>
            </label>
          </div>
        )}
        <label className="flex items-center gap-2 text-sm mt-3">
          <input type="checkbox" checked={feeSponsorshipEnabled} onChange={(event) => setFeeSponsorshipEnabled(event.target.checked)} />
          {t('sponsor.fee.invoiceOption')}
        </label>
      </div>

      <div>
        <label className="label" htmlFor="seller-muxed-address">
          {t('ui.muxed.payment.address.optional.e6bc12')}
        </label>
        <input
          id="seller-muxed-address"
          type="text"
          className={`input text-sm ${muxedAddressError ? 'border-red-500' : ''}`}
          placeholder={t('ui.m.address.for.this.invoice.5a86b5')}
          value={muxedAddress}
          onChange={(e) => {
            setMuxedAddress(e.target.value);
            setMuxedAddressError('');
          }}
          aria-invalid={Boolean(muxedAddressError)}
          aria-describedby={muxedAddressError ? 'muxed-address-error' : undefined}
        />
        {muxedAddressError && (
          <p id="muxed-address-error" className="text-sm text-red-600 mt-1">
            {muxedAddressError}
          </p>
        )}
        <p className="text-xs text-gray-500 mt-1">
          {t('ui.the.payment.address.must.belong.to.your.connecte.b5fdf2')}
        </p>
      </div>

      <div>
        <label className="label" htmlFor="invoice-description">{t('ui.description.55f8eb')}</label>
        <textarea
          id="invoice-description"
          className="input min-h-[80px] resize-none text-sm"
          placeholder={t('ui.what.is.this.invoice.for.a3f231')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={500}
        />
      </div>

      <div>
        <label className="label" htmlFor="invoice-memo">
          {t('ui.memo.optional.40c6ae')}
        </label>
        <input
          id="invoice-memo"
          ref={memoInput}
          type="text"
          className={`input text-sm ${memoTooLong ? 'border-red-500' : ''}`}
          placeholder={t('ui.payment.reference.e.g.inv.2026.3a0580')}
          value={memo}
          onChange={(e) => setMemo(e.target.value)}
          aria-invalid={memoTooLong}
          aria-describedby={memoTooLong ? `${memoCounterId} ${memoErrorId}` : memoCounterId}
        />
        <p
          id={memoCounterId}
          aria-live="polite"
          className={`text-xs mt-1 ${memoTooLong ? 'text-red-600 font-semibold' : 'text-gray-500'}`}
        >
          {memoBytes}/{MAX_MEMO_BYTES} bytes
        </p>
        {memoTooLong && (
          <p id={memoErrorId} role={memoSubmitted ? 'alert' : undefined} className="text-sm text-red-600 mt-1">
            Memo is {memoBytes} bytes. Stellar allows at most {MAX_MEMO_BYTES} bytes, and
            non-ASCII characters use more than one byte each.
          </p>
        )}
      </div>

      <div>
        <label className="label" htmlFor="invoice-seller-name">
          {t('ui.your.display.name.optional.7d6f47')}
        </label>
        <input
          id="invoice-seller-name"
          type="text"
          className="input text-sm"
          placeholder={t('ui.your.name.or.business.2f5c0f')}
          value={sellerName}
          onChange={(e) => setSellerName(e.target.value)}
          maxLength={80}
        />
      </div>

      <div>
        <label className="label" htmlFor="invoice-expiry">
          {t('ui.expiry.optional.728bac')}
        </label>
        <input
          id="invoice-expiry"
          type="datetime-local"
          className={`input text-sm ${expiryError ? 'border-red-500' : ''}`}
          value={expiresAt}
          onChange={(e) => handleExpiryChange(e.target.value)}
          aria-invalid={Boolean(expiryError)}
          aria-describedby={expiryError ? 'expiry-error' : 'expiry-hint'}
        />
        {expiryError ? (
          <p id="expiry-error" role="alert" className="text-sm text-red-600 mt-1">
            {expiryError}
          </p>
        ) : (
          <p id="expiry-hint" className="text-xs text-gray-500 mt-1">
            {t('ui.must.be.in.the.future.leave.empty.to.use.the.sev.33b61f')}
          </p>
        )}
      </div>

      <div>
        <label className="label" htmlFor="invoice-client-name">{t('ui.client.name.optional.5d9fa3')}</label>
        <input
          id="invoice-client-name"
          type="text"
          className="input text-sm"
          placeholder={t('ui.client.or.company.name.72b53d')}
          value={customerName}
          onChange={(e) => setCustomerName(e.target.value)}
          maxLength={80}
        />
      </div>

      <div>
        <label className="label" htmlFor="invoice-client-email">{t('ui.client.email.optional.b3d576')}</label>
        <input
          id="invoice-client-email"
          ref={emailInput}
          type="email"
          className={`input text-sm ${emailError ? 'border-red-500' : ''}`}
          placeholder={t('ui.client.example.com.for.sending.the.invoice.ac9429')}
          value={customerEmail}
          onChange={(e) => handleEmailChange(e.target.value)}
          maxLength={255}
          aria-invalid={Boolean(emailError)}
          aria-describedby={emailError ? 'email-error' : undefined}
        />
        {emailError ? (
          <p id="email-error" role="alert" className="text-sm text-red-600 mt-1">
            {emailError}
          </p>
        ) : (
          <p className="text-xs text-gray-500 mt-1">
            {t('ui.used.only.to.send.the.invoice.or.payment.proof.n.de9327')}
          </p>
        )}
      </div>

      <button
        type="submit"
        disabled={loading}
        aria-busy={loading}
        className="btn btn-primary w-full flex items-center justify-center gap-2 mt-6"
      >
        {loading ? (
          <>
            <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
            {t('ui.creating.28ea76')}
          </>
        ) : (
          'Create Invoice'
        )}
      </button>
    </form>
  );
}
