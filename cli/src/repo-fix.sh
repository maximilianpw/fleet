# Only invoked via Endpoint::Local. Never run this script in a host probe.
fail() { echo "$1"; exit 1; }
expand_root "$1" && usable_root "$root" && cd "$root" || fail checkout
[ -d .git ] && [ ! -L .git ] && [ -f .git/config ] && [ ! -L .git/config ] && [ ! -e .git/worktrees ] && [ ! -e .git/commondir ] || fail checkout
export GIT_CEILING_DIRECTORIES="${root%/*}"
[ "$(git rev-parse --show-toplevel)" = "$root" ] || fail checkout
before=$(identity "$2") && after=$(identity "$3") || fail unsafe
[ "$2" != "$3" ] || fail unchanged

# Cooperate with Git's config writers. Check the expected value under the
# lock; --fixed-value alone would append when the old URL is absent.
if [ "$4" = apply ]; then
    [ ! -e .git/config.lock ] && [ ! -L .git/config.lock ] || fail locked
    umask 077
    (set -C; : >.git/config.lock) || fail locked
    trap 'rm -f .git/config.lock' 0
fi
read_origin
[ "$origin" = "$before" ] && [ "$url" = "$2" ] || fail mismatch
[ "$(git config --file .git/config --get-all remote.origin.url)" = "$2" ] || fail mismatch
git config --get-regexp '^(remote[.]origin[.]pushurl|url[.].*[.](insteadof|pushinsteadof))$' >/dev/null
[ "$?" = 1 ] || fail ambiguous
if [ "$4" = apply ]; then
    cp -p .git/config .git/config.lock &&
        git config --file .git/config.lock --fixed-value --replace-all remote.origin.url "$3" "$2" || fail write
    trap - 0
    mv .git/config.lock .git/config || { rm -f .git/config.lock; fail write; }
fi
line "$before $after"
