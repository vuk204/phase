import { useEffect, useState, useSyncExternalStore } from "react";

import type { GameFormat } from "../adapter/types";
import { DECKS_CHANGED_EVENT } from "../constants/storage";
import { isDuelDeck, withDuelDeckProducts } from "../services/duelDecks";
import { loadSetList } from "./useSetList";

export interface DeckCardEntry {
  name: string;
  count: number;
}

export interface DeckEntry {
  code: string;
  name: string;
  type: string;
  /** "Elves vs. Goblins", for a half of a two-deck product. From the set list, never from the file. */
  product?: string;
  releaseDate?: string;
  /** Share of mainboard+commander copies (counting duplicates) the engine
   *  can play right now, rounded to the nearest percent. 100 = fully
   *  playable; lower values mean some cards will silently no-op. */
  coveragePct: number;
  /** Unique card names the engine can't play yet. Empty/omitted at 100%. */
  unsupported?: string[];
  mainBoard: DeckCardEntry[];
  sideBoard?: DeckCardEntry[];
  commander?: DeckCardEntry[];
}

export type DeckMap = Record<string, DeckEntry>;

/** The decks as the file lists them, before the set list gives Duel Decks their titles. */
export type PublishedDeckMap = Record<string, Omit<DeckEntry, "product">>;

/**
 * The format a precon's product line is offered under, or `undefined` for a line
 * the client does not offer. Duel Decks were never built for a sanctioned format:
 * they span many sets, and a withdrawn card leaves one a card short of sixty.
 * Freeform is the format with no card pool, ban list or deck minimum. Whether a
 * listed deck is legal there stays the engine's answer.
 */
export function preconFormat(deck: DeckEntry): GameFormat | undefined {
  if (deck.type === "Commander Deck") return "Commander";
  return isDuelDeck(deck) ? "Freeform" : undefined;
}

/** The published decks as downloaded, kept so that only the set list is requested again. */
let published: PublishedDeckMap | null = null;
/**
 * The decks on offer: the published ones, less the Duel Decks still waiting for their titles.
 * Replaced only by a map with more decks, for the page's lifetime: a deck offered once may have
 * been chosen, so a later set list that no longer names its set does not take it away.
 */
let available: DeckMap | null = null;
/**
 * Whether the last set list received names the set of every published Duel Deck by itself. Titles
 * collected from several lists do not count: only the last list is kept for a later visit.
 */
let complete = false;
let fetchPromise: Promise<DeckMap | null> | null = null;
/** Whether any load has settled. */
let settled = false;

const deckCount = (decks: PublishedDeckMap | null) => Object.keys(decks ?? {}).length;

function isDeckMap(value: unknown): value is PublishedDeckMap {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
    return false;
  }

  const isCardList = (cards: unknown) => Array.isArray(cards) && cards.every((card) => {
    if (!card || typeof card !== "object" || Array.isArray(card)) return false;
    const entry = card as Partial<DeckCardEntry>;
    return typeof entry.name === "string" && typeof entry.count === "number";
  });

  return Object.values(value).every((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const deck = value as Partial<DeckEntry>;
    return typeof deck.code === "string"
      && typeof deck.name === "string"
      && typeof deck.type === "string"
      && typeof deck.coveragePct === "number"
      && (deck.releaseDate === undefined || typeof deck.releaseDate === "string")
      && (deck.unsupported === undefined
        || (Array.isArray(deck.unsupported) && deck.unsupported.every((name) => typeof name === "string")))
      && isCardList(deck.mainBoard)
      && (deck.sideBoard === undefined
        || isCardList(deck.sideBoard))
      && (deck.commander === undefined
        || isCardList(deck.commander));
  });
}

/** `decks` without any `product` the file carries: saved copies are found by the set list's title. */
function withoutFileProducts(decks: DeckMap): PublishedDeckMap {
  return Object.fromEntries(
    Object.entries(decks).map(([deckId, { product: _product, ...deck }]) => [deckId, deck]),
  );
}

/**
 * What a caller can use while Duel Decks wait for their titles, because the set list could not
 * be loaded or does not name their set yet: `"available"` takes the decks on offer, `"complete"`
 * takes them only once one set list covers them all, as a later visit needs.
 */
export type PreconCatalogNeed = "available" | "complete";

/** The published decks, or `null` if what `need` asks for could not be loaded; the next call tries again. */
export function loadPreconDeckMap(need: PreconCatalogNeed = "available"): Promise<DeckMap | null> {
  if (!fetchPromise) {
    const before = available;
    const pending = (async () => {
      if (!published) {
        const response = await fetch(__DECKS_URL__);
        if (!response.ok) return null;
        const data: unknown = await response.json();
        if (!isDeckMap(data)) return null;
        published = withoutFileProducts(data);
      }
      const sets = await loadSetList(settled ? "refresh" : "cached");
      const titled = withDuelDeckProducts(published, sets);
      complete = deckCount(titled) === deckCount(published);
      // In the file's order, each deck under the title it was first offered with.
      const offered: DeckMap = {};
      for (const deckId of Object.keys(published)) {
        const deck = available?.[deckId] ?? titled[deckId];
        if (deck) offered[deckId] = deck;
      }
      if (!available || deckCount(offered) > deckCount(available)) available = offered;
      return available;
    })()
      .catch(() => null);
    fetchPromise = pending;
    void pending.then(() => {
      if (!complete && fetchPromise === pending) fetchPromise = null;
      const added = settled && available !== before;
      settled = true;
      // The deck grid, the AI deck catalog and an open picker were built without the decks
      // this load added; have them read again.
      if (added) window.dispatchEvent(new Event(DECKS_CHANGED_EVENT));
    });
  }
  return need === "complete" ? fetchPromise.then(() => (complete ? available : null)) : fetchPromise;
}

export type UseDecksStatus = "loading" | "success" | "error";

export interface UseDecksResult {
  /** Catalog entries keyed by MTGJSON filename stem; `null` until the first fetch settles. */
  decks: DeckMap | null;
  status: UseDecksStatus;
  /**
   * How loading the Duel Decks still waiting for their titles stands; `null` once `decks` has
   * every published deck.
   */
  missing: "loading" | "error" | null;
}

/**
 * Returns the preconstructed deck catalog keyed by deck id (MTGJSON filename
 * stem, e.g. `RedDeckB_10E`). Includes every deck above MIN_DECK_CARDS, except
 * Duel Decks still waiting for their titles (see `PreconCatalogNeed`) — each
 * entry carries a `coveragePct`, so consumers (e.g. the precon picker) can
 * apply their own coverage-floor filter rather than dropping decks at build
 * time.
 *
 * Loads when `active` turns true, so a picker that stays mounted while closed
 * tries again after an incomplete load each time it is opened. Decks already
 * loaded stay listed meanwhile, and decks another caller's load adds appear.
 */
export function useDecks(active: boolean): UseDecksResult {
  const decks = useSyncExternalStore(subscribeToDecks, () => available);
  const [status, setStatus] = useState<UseDecksStatus>("loading");

  useEffect(() => {
    if (!active || complete) return;
    let current = true;
    setStatus("loading");
    void loadPreconDeckMap().then((d) => {
      if (current) setStatus(d ? "success" : "error");
    });
    return () => {
      current = false;
    };
  }, [active]);

  const everyDeckListed = decks !== null && deckCount(decks) === deckCount(published);
  return {
    decks,
    status: decks ? "success" : status,
    missing: everyDeckListed ? null : status === "loading" ? "loading" : "error",
  };
}

function subscribeToDecks(onChange: () => void): () => void {
  window.addEventListener(DECKS_CHANGED_EVENT, onChange);
  return () => window.removeEventListener(DECKS_CHANGED_EVENT, onChange);
}
