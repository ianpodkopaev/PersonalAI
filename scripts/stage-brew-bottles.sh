#!/usr/bin/env bash
# stage-brew-bottles.sh — pre-stage Homebrew bottles for offline builds.
#
# Resolves the dependency closure of a formula list against the Homebrew
# formulae API and downloads the arm64 bottle for every formula in the
# closure, for each requested macOS platform key. The builder then extracts
# them into a private prefix and builds openconnect (and picks up ripgrep /
# ffmpeg) with zero network access.
#
# Usage: scripts/stage-brew-bottles.sh [out-dir]
#   out-dir default: <repo>/macbuild/brew-bottles
#
# Outputs: <out-dir>/<platform-key>/<name>--<version>.bottle.tar.gz plus
# <out-dir>/<platform-key>/MANIFEST (name<TAB>version<TAB>sha256<TAB>file).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$ROOT/macbuild/brew-bottles}"
API="https://formulae.brew.sh/api"

# Top-level formulas the fat bundle needs from Homebrew:
#   openconnect build deps (mirrors the pinned openconnect.rb) + agent tools.
TOP_FORMULAS=(autoconf automake libtool pkgconf gmp gnutls nettle p11-kit stoken libxml2 ripgrep ffmpeg)

# Platform keys to stage (brew's arm64 bottle tags). sonoma=macOS 14,
# sequoia=macOS 15, tahoe=macOS 26; golden_gate=the next one. The builder
# picks by `sw_vers -productVersion`.
PLATFORM_KEYS=(arm64_sonoma arm64_sequoia arm64_tahoe arm64_golden_gate)

command -v curl >/dev/null 2>&1 || { echo "error: curl required" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "error: node required (JSON parsing)" >&2; exit 1; }

fetch_json() { # fetch_json <path> -> stdout
  curl -fsSL --connect-timeout 15 --max-time 60 "$API/formula/$1.json"
}

# ghcr.io anonymous pull token (public bottles need no credentials, but a
# token avoids rate-limit surprises).
TOKEN=""
gh_token() {
  if [[ -z "$TOKEN" ]]; then
    TOKEN="$(curl -fsS --connect-timeout 15 --max-time 30 \
      "https://ghcr.io/token?scope=repository:homebrew/core/${1}:pull" 2>/dev/null |
      node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).token||'')}catch{console.log('')}})" || true)"
  fi
  echo "$TOKEN"
}

download_blob() { # download_blob <name> <url> <dest>
  local name="$1" url="$2" dest="$3"
  local tok; tok="$(gh_token "$name")"
  if [[ -n "$tok" ]]; then
    curl -fsSL --connect-timeout 20 --max-time 600 -H "Authorization: Bearer $tok" "$url" -o "$dest"
  else
    curl -fsSL --connect-timeout 20 --max-time 600 "$url" -o "$dest"
  fi
}

# Resolve the transitive closure (required deps only) for one platform key.
# Emits lines: name<TAB>version<TAB>sha256<TAB>bottle-url  ("" url = no bottle)
resolve_closure() { # resolve_closure <platform-key>
  local key="$1"
  local -a queue=("${TOP_FORMULAS[@]}")
  local -A seen=()
  while [[ ${#queue[@]} -gt 0 ]]; do
    local name="${queue[0]}"; queue=("${queue[@]:1}")
    [[ -n "${seen[$name]:-}" ]] && continue
    seen[$name]=1
    local json file url version sha
    if ! json="$(fetch_json "$name" 2>/dev/null)"; then
      echo "warning: no API entry for $name — skipping" >&2
      continue
    fi
    # Required deps recurse into the queue.
    while IFS= read -r dep; do
      [[ -n "$dep" ]] && queue+=("$dep")
    done < <(printf '%s' "$json" | node -e "
      let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
        try { const j=JSON.parse(s);
          for (const d of (j.dependencies||[])) console.log(d);
        } catch {}
      })")
    # Bottle URL for this platform key (empty when the formula has none).
    file="$(printf '%s' "$json" | node -e "
      let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
        try { const j=JSON.parse(s);
          const f=((j.bottle||{}).stable||{}).files||{};
          const e=f['$key'];
          if (e) console.log([e.url||'', e.sha256||'', j.versions.stable].join('\t'));
        } catch {}
      })")"
    if [[ -n "$file" ]]; then
      url="$(printf '%s' "$file" | cut -f1)"
      sha="$(printf '%s' "$file" | cut -f2)"
      version="$(printf '%s' "$file" | cut -f3)"
      printf '%s\t%s\t%s\t%s\n' "$name" "$version" "$sha" "$url"
    else
      printf '%s\t%s\t%s\t%s\n' "$name" "?" "" ""
    fi
  done
}

for key in "${PLATFORM_KEYS[@]}"; do
  dir="$OUT/$key"
  mkdir -p "$dir"
  echo "==> Staging $key…"
  : > "$dir/MANIFEST.tmp"
  while IFS=$'\t' read -r name version sha url; do
    [[ -z "$name" ]] && continue
    if [[ -z "$url" || "$url" == "?" ]]; then
      echo "    $name: no bottle for $key (skipped)"
      continue
    fi
    dest="$dir/$name--$version.bottle.tar.gz"
    if [[ -f "$dest" ]]; then
      # Verify the existing file against the API sha when we have one.
      if [[ -n "$sha" ]]; then
        have="$(shasum -a 256 "$dest" 2>/dev/null | awk '{print $1}' || sha256sum "$dest" | awk '{print $1}')"
        [[ "$have" == "$sha" ]] || { echo "    $name: cached file sha mismatch — re-downloading" >&2; rm -f "$dest"; }
      fi
    fi
    if [[ ! -f "$dest" ]]; then
      echo "    $name $version"
      if ! download_blob "$name" "$url" "$dest"; then
        echo "    warning: download failed for $name — removing partial" >&2
        rm -f "$dest"
        continue
      fi
    fi
    if [[ -n "$sha" ]]; then
      have="$(shasum -a 256 "$dest" 2>/dev/null | awk '{print $1}' || true)"
      [[ -z "$have" ]] && have="$(sha256sum "$dest" | awk '{print $1}')"
      if [[ "$have" != "$sha" ]]; then
        echo "    error: sha256 mismatch for $name (got $have)" >&2
        rm -f "$dest"
        exit 1
      fi
    fi
    printf '%s\t%s\t%s\t%s\n' "$name" "$version" "$sha" "$(basename "$dest")" >> "$dir/MANIFEST.tmp"
  done < <(resolve_closure "$key" | sort -u)
  mv "$dir/MANIFEST.tmp" "$dir/MANIFEST"
  total="$(du -sh "$dir" 2>/dev/null | awk '{print $1}')"
  echo "    $key: $(wc -l < "$dir/MANIFEST") bottles, $total"
done

echo "==> Done. Staged under: $OUT"
