// Bank implementations by id (the "implementation" of a connection in
// config.json). fakebank is only used when a config names it (tests,
// dev-up.sh --fake), explore only by dev-up.sh --explore (a real bank driven
// by hand); storebrand drives the real Storebrand netbank (banks/storebrand.ts),
// sparebank1 SpareBank 1's netbank (banks/sparebank1.ts), flekkefjord
// Flekkefjord Sparebank's TietoEvry netbank (banks/flekkefjord.ts).
import type { BankFactory } from './types.ts';
import { fakebankFactory } from './banks/fakebank.ts';
import { exploreFactory } from './banks/explore.ts';
import { storebrandFactory } from './banks/storebrand.ts';
import { sparebank1Factory } from './banks/sparebank1.ts';
import { flekkefjordFactory } from './banks/flekkefjord.ts';

export const implementations: Record<string, BankFactory> = {
  fakebank: fakebankFactory,
  explore: exploreFactory,
  storebrand: storebrandFactory,
  sparebank1: sparebank1Factory,
  flekkefjord: flekkefjordFactory,
};
