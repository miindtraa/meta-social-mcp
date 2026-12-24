import assert from "node:assert/strict";
import { skipVerdict, skipBands, lowInteraction } from "../dist/signals.js";

assert.equal(skipVerdict(23.4), "keep");
assert.equal(skipVerdict(45), "rework opening");
assert.equal(skipVerdict(55), "drop");
assert.equal(skipVerdict(undefined), undefined);

const bands = skipBands([{ skipRatePct: 30, views: 3000 }, { skipRatePct: 40, views: 1000 }, { skipRatePct: 70, views: 150 }, { views: 600 }]);
assert.deepEqual(bands.map((b) => b.reels), [2, 0, 1]);
assert.equal(bands[0].medianViews, 2000);
assert.equal(bands[0].over1000Views, 2);
assert.equal(skipBands([{ views: 600 }]), undefined);

// Many views, almost no interaction: flagged. Real hits and small posts: not flagged.
assert.match(lowInteraction({ views: 126345, likes: 265, comments: 7 }), /possibly boosted/);
assert.match(lowInteraction({ views: 1325943, likes: null, comments: 55 }), /likes hidden/);
assert.equal(lowInteraction({ views: 174473, likes: 5093, comments: 79 }), undefined);
assert.equal(lowInteraction({ views: 21327, likes: null, comments: 470 }), undefined);
assert.equal(lowInteraction({ views: 900, likes: 0, comments: 0 }), undefined);
console.log("signals tests passed");
