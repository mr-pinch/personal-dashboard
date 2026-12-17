// Explore mode (laptop only, `dev-up.sh --explore <name>`): the user logs in
// to a real bank by hand in the bank Chrome (noVNC) while capture records
// what the bank does, so the bank's real implementation can be planned from
// evidence. The worker drives nothing: login only opens the start page.
// Capture for these connections never writes request bodies, hides cookie
// and authorization header values and redacts the fødselsnummer (main.ts
// sets that up with setCaptureOptions()).
import type { BankFactory, BankingSolution, Feature, SessionInfo } from '../types.ts';

const STEP_MS = 30_000;
const NOT_SUPPORTED = 'Not supported in explore mode.';
const notLoggedIn = (): SessionInfo => ({ loggedIn: false, expiresAt: null, bankSessionId: null });

export const exploreFactory: BankFactory = ({ page, connection }) => {
  const startUrl = connection.startUrl;
  const allowlist = [...(connection.allowlist ?? [])];
  if (!startUrl) throw new Error(`Explore connection ${connection.id} has no startUrl.`);

  const solution: BankingSolution = {
    id: 'explore',
    features: () => new Set<Feature>(),
    allowlist: () => [...allowlist],
    async login(emit) {
      await page.goto(startUrl, { timeout: STEP_MS });
      emit({ type: 'progress', message: 'Log in yourself in the bank browser (noVNC).' });
      return notLoggedIn();
    },
    async isLoggedIn() {
      return notLoggedIn();
    },
    async keepalive() {
      return notLoggedIn();
    },
    async logout() {
      await page.goto('about:blank', { timeout: STEP_MS });
    },
    async accounts() {
      throw new Error(NOT_SUPPORTED);
    },
    async transactions() {
      throw new Error(NOT_SUPPORTED);
    },
  };
  return solution;
};
