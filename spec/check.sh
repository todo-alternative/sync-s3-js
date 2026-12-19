#!/bin/sh
# Runs the model checker on the engine's design, then on each deliberate
# mistake, then on the probes. Needs Java and tla2tools.jar (see README.md).
#
#   TLA_JAR=/path/to/tla2tools.jar spec/check.sh
#
# Expect: "none", "PassGone" and "CompactIncomplete" pass; the other five
# mistakes fail; and all four probes are violated.

set -u
jar="${TLA_JAR:?set TLA_JAR to the path of tla2tools.jar}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp "$here/SyncEngine.tla" "$here"/*.cfg "$work/"
cd "$work" || exit 1

# The PlusCal algorithm is translated here, in the copy, so the file in the
# repository holds only what a person wrote.
java -cp "$jar" pcal.trans -nocfg SyncEngine.tla >pcal.log 2>&1 || { cat pcal.log; exit 1; }

tlc() { java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -config "$1" "$2" SyncEngine.tla 2>&1; }
verdict() { # the name of the first invariant violated, or nothing
  sed -n 's/^Error: Invariant \([A-Za-z]*\) is violated.*/\1/p' "$1" | head -1
}
finished() { grep -q 'Model checking completed' "$1" || grep -q 'is violated' "$1"; }

status=0
for fault in none PassGone CompactIncomplete AckFirst ReuseSeq CoverRetried SkipUnreadable DeleteTooMuch; do
  sed "s/Fault = \"none\"/Fault = \"$fault\"/" SyncEngine.cfg > "run-$fault.cfg"
  # A mistake is judged on what the user would see: devices at rest that
  # do not hold everything. The design itself is held to all the properties.
  [ "$fault" = none ] || sed -i '/^  NothingLost$/d; /^  NumbersNotReused$/d' "run-$fault.cfg"
  tlc "run-$fault.cfg" -cleanup > "$fault.log"
  finished "$fault.log" || { echo "$fault: did not finish"; tail -20 "$fault.log"; status=1; continue; }
  broke="$(verdict "$fault.log")"
  states="$(sed -n 's/^\([0-9]*\) states generated, \([0-9]*\) distinct.*/\2 distinct states/p' "$fault.log" | tail -1)"
  case "$fault" in
    none|PassGone|CompactIncomplete) want= ;;
    *) want=Agreement ;;
  esac
  if [ "$broke" = "$want" ]; then echo "ok    $fault: ${broke:-holds} ($states)"
  else echo "WRONG $fault: expected ${want:-to hold}, got ${broke:-holds} ($states)"; status=1; fi
done

# TLC stops at the first invariant violated, so each probe has a run of its own.
for probe in NeverSettles NeverSettlesAfterCompaction NeverFindsOneGone NeverLosesARetriedObject; do
  sed "/^  Never/d; s/^INVARIANTS\$/INVARIANTS\n  $probe/" Probes.cfg > "run-$probe.cfg"
  tlc "run-$probe.cfg" -cleanup > "$probe.log"
  if [ "$(verdict "$probe.log")" = "$probe" ]; then echo "ok    probe $probe: reached"
  else echo "WRONG probe $probe: never reached"; status=1; fi
done

[ -n "${KEEP_LOGS:-}" ] && { mkdir -p "$here/logs"; cp ./*.log "$here/logs/"; echo "logs in $here/logs"; }
exit $status
