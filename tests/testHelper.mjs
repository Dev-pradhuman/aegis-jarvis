import { clearCatalogCache } from '../server/safety/spendPolicy.js';
import { clearToolFilterCache } from '../server/core/toolFilter.js';

export function resetCaches() {
  clearCatalogCache();
  clearToolFilterCache();
}
