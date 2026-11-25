import { clearCatalogCache } from '../server/safety/spendPolicy.js';
import { clearToolFilterCache } from '../server/toolFilter.js';

export function resetCaches() {
  clearCatalogCache();
  clearToolFilterCache();
}
