import { AsyncLocalStorage } from 'node:async_hooks';

interface SellerActorContext {
  actor: string;
  sellerAccount: string;
}

const sellerActorStore = new AsyncLocalStorage<SellerActorContext>();

export function runWithSellerActor<T>(context: SellerActorContext, fn: () => T): T {
  return sellerActorStore.run(context, fn);
}

export function currentSellerActor(): string | undefined {
  return sellerActorStore.getStore()?.actor;
}

export function currentActingSeller(): string | undefined {
  return sellerActorStore.getStore()?.sellerAccount;
}
