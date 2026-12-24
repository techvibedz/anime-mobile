import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useWindowDimensions } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

export type CardLayout = "compact" | "comfortable" | "list";

/** Every full-page grid owns its saved layout; changing one never affects another. */
export type CardLayoutScope =
  | "search"
  | "mylist"
  | "upcoming"
  | "seasons"
  | "dubbed"
  | "popular"
  | "see-all"
  | "related"
  | "title"
  | "manga-search"
  | "manga-library";

const KEY_PREFIX = "@settings_card_layout:";
const DEFAULT_LAYOUT: CardLayout = "compact";

export const CARD_LAYOUTS: readonly CardLayout[] = ["compact", "comfortable", "list"];
export const isCardLayout = (value: unknown): value is CardLayout =>
  value === "compact" || value === "comfortable" || value === "list";
/** Next layout in the press-to-cycle order. */
export function nextCardLayout(value: CardLayout): CardLayout {
  return CARD_LAYOUTS[(CARD_LAYOUTS.indexOf(value) + 1) % CARD_LAYOUTS.length];
}

type ScopeStore = {
  current: CardLayout;
  revision: number;
  hydration?: Promise<void>;
  writes: Promise<void>;
  listeners: Set<() => void>;
};

const stores = new Map<CardLayoutScope, ScopeStore>();

function storeFor(scope: CardLayoutScope): ScopeStore {
  let store = stores.get(scope);
  if (!store) {
    store = { current: DEFAULT_LAYOUT, revision: 0, writes: Promise.resolve(), listeners: new Set() };
    stores.set(scope, store);
  }
  return store;
}

export const getCardLayout = (scope: CardLayoutScope): CardLayout => storeFor(scope).current;

export function subscribeCardLayout(scope: CardLayoutScope, listener: () => void): () => void {
  const store = storeFor(scope);
  store.listeners.add(listener);
  return () => { store.listeners.delete(listener); };
}

export function hydrateCardLayout(scope: CardLayoutScope): Promise<void> {
  const store = storeFor(scope);
  if (!store.hydration) {
    const startedAt = store.revision;
    store.hydration = AsyncStorage.getItem(KEY_PREFIX + scope).then((saved) => {
      if (store.revision === startedAt && isCardLayout(saved) && store.current !== saved) {
        store.current = saved;
        for (const listener of store.listeners) listener();
      }
    }).catch(() => {});
  }
  return store.hydration;
}

export function setCardLayout(scope: CardLayoutScope, value: CardLayout): Promise<void> {
  const store = storeFor(scope);
  if (!isCardLayout(value)) return store.writes;
  store.revision++;
  if (store.current !== value) {
    store.current = value;
    for (const listener of store.listeners) listener();
  }
  // Serialize quick taps per page so an older write can't become the saved choice.
  store.writes = store.writes.then(() => AsyncStorage.setItem(KEY_PREFIX + scope, value)).catch(() => {});
  return store.writes;
}

export function cardLayoutMetrics(layout: CardLayout, viewportWidth: number, gap = 12, padding = 20) {
  const contentWidth = Math.max(1, viewportWidth - padding * 2);
  const desiredColumns = layout === "compact" ? 3 : layout === "comfortable" ? 2 : 1;
  const columns = Math.min(desiredColumns, Math.max(1, Math.floor((contentWidth + gap) / (92 + gap))));
  // Floor to 2dp so float epsilon can't overflow a flexWrap grid and wrap a
  // card onto its own line (which reads as a huge gap).
  const cardWidth = Math.floor(((contentWidth - gap * (columns - 1)) / columns) * 100) / 100;
  return { columns, cardWidth, contentWidth };
}

export function useCardLayout(scope: CardLayoutScope, gap = 12, padding = 20) {
  const { width } = useWindowDimensions();
  // Stable per-scope identities; useSyncExternalStore resubscribes if they change.
  const subscribe = useMemo(() => (listener: () => void) => subscribeCardLayout(scope, listener), [scope]);
  const snapshot = useMemo(() => () => getCardLayout(scope), [scope]);
  const layout = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => { void hydrateCardLayout(scope); }, [scope]);
  const metrics = cardLayoutMetrics(layout, width, gap, padding);
  return {
    layout,
    setLayout: useMemo(() => (value: CardLayout) => setCardLayout(scope, value), [scope]),
    ...metrics,
    // The app is locked LTR (see app/_layout.tsx), so grids fill right-to-left
    // explicitly: the first result sits top-right, where an Arabic reader starts.
    columnWrapperStyle: metrics.columns > 1 ? { gap, flexDirection: "row-reverse" as const } : undefined,
  };
}
