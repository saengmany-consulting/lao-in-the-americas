#!/usr/bin/env bash
# Builds the deployable "harvest" Edge Function into .build/harvest:
#   index.ts   – entry point (creates the Supabase client from the function's env)
#   actions.js – esbuild bundle of supabase/functions/harvest/lib/actions.ts + imports
# Requires deno (tests/type check) and esbuild (npx esbuild works).
set -euo pipefail
cd "$(dirname "$0")/.."
SRC=supabase/functions/harvest
OUT=.build/harvest
deno test --allow-net=none "$SRC/tests/"
deno check "$SRC/index.ts"
mkdir -p "$OUT"
npx --yes esbuild@0.25 "$SRC/lib/actions.ts" --bundle --format=esm --platform=neutral --target=es2022 \
  --minify-whitespace --minify-syntax --external:'npm:*' --legal-comments=none --outfile="$OUT/actions.js"
sed 's#"./lib/actions.ts"#"./actions.js"#' "$SRC/index.ts" > "$OUT/index.ts"
echo "Built $OUT. Deploy index.ts + actions.js as the Edge Function \"harvest\" with JWT verification off (the function checks editors itself)."
