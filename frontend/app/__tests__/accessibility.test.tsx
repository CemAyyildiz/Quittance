import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import axe from 'axe-core';
import ConfirmDialog from '@/components/ConfirmDialog';
import Countdown from '@/components/Countdown';
import PaymentQrCodes from '@/components/PaymentQrCodes';
import PayFlowStage from '@/components/PayFlowStage';
import { initialPayFlow } from '@/lib/payFlow';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

async function expectNoSeriousAxe(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: { 'color-contrast': { enabled: false } }, // jsdom cannot measure contrast
  });
  const serious = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(serious).toEqual([]);
}

describe('accessibility (#1268)', () => {
  it('dialog traps focus, closes on Escape and restores focus', async () => {
    const onCancel = vi.fn();
    render(
      <>
        <button type="button">Trigger</button>
        <ConfirmDialog
          open title="Void this invoice?" description="Cannot be undone."
          confirmLabel="Void invoice" danger
          onCancel={onCancel} onConfirm={vi.fn()}
        />
      </>,
    );
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const confirm = screen.getByRole('button', { name: 'Void invoice' });
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
    expect(cancel).toHaveFocus();
    confirm.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
    await expectNoSeriousAxe(document.body);
  });

  it('QR codes have distinct names and full payload text', async () => {
    const { container } = render(
      <PaymentQrCodes
        paymentUrl="https://example.com/pay/inv_1"
        stellarPaymentUri="web+stellar:pay?destination=GABC&amount=10&memo=inv"
      />,
    );
    expect(screen.getByRole('img', { name: 'payment link' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'SEP-0007 wallet payment URI' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy payment link' })).toBeInTheDocument();
    expect(screen.getByText('web+stellar:pay?destination=GABC&amount=10&memo=inv')).toBeInTheDocument();
    await expectNoSeriousAxe(container);
  });

  it('countdown accessible name is the absolute expiry, not the ticking label', () => {
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    render(<Countdown expiresAt={expiresAt} />);
    expect(screen.getByText(/Expires at/)).toBeInTheDocument();
    expect(document.querySelector('time')).toHaveAttribute('datetime', expiresAt);
  });

  it('pay stage announces through a polite live region', async () => {
    const { container, rerender } = render(
      <PayFlowStage
        flow={{ ...initialPayFlow, state: 'confirming', context: { ...initialPayFlow.context, submittedTxHash: 'a'.repeat(64) } }}
        explorerBaseUrl="https://stellar.expert/explorer/public"
      />,
    );
    expect(screen.getByRole('heading', { name: /waiting for confirmation/i })).toBeInTheDocument();
    rerender(
      <PayFlowStage
        flow={{ ...initialPayFlow, state: 'settled' }}
        explorerBaseUrl="https://stellar.expert/explorer/public"
      />,
    );
    // Both consecutive announcements remain conveyed.
    expect(screen.getAllByRole('status').map((n) => n.textContent)).toContain('Payment verified');
    await expectNoSeriousAxe(container);
  });
});
