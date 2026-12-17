<?php

// Line-level 3-way merge, used when git merge-file conflicts. merge-file
// treats edits to neighbouring lines as one clashing block; here each side's
// changes are split into single-line edits, edits made identically on both
// sides count once, and only edits to the same base line (or insertions at
// the same point) that differ are a conflict. Pure, no I/O.

/**
 * Merge $ours and $theirs (both edited from $base). Returns the merged text
 * or null on conflict.
 */
function mergeLines($ours, $base, $theirs) {
    $baseLines = explode("\n", $base);
    $oursEdits = lineEdits($baseLines, explode("\n", $ours));
    $theirsEdits = lineEdits($baseLines, explode("\n", $theirs));

    $edits = $oursEdits;
    foreach ($theirsEdits as $t) {
        if (in_array($t, $oursEdits, true)) {
            continue;
        }
        foreach ($oursEdits as $o) {
            if (!in_array($o, $theirsEdits, true) && editsClash($o, $t)) {
                return null;
            }
        }
        $edits[] = $t;
    }

    // Insertions at a point go before a replacement starting there.
    usort($edits, fn($a, $b) => array($a[0], $a[1]) <=> array($b[0], $b[1]));
    $out = array();
    $pos = 0;
    foreach ($edits as list($start, $end, $lines)) {
        array_push($out, ...array_slice($baseLines, $pos, $start - $pos));
        array_push($out, ...$lines);
        $pos = $end;
    }
    array_push($out, ...array_slice($baseLines, $pos));
    return implode("\n", $out);
}

// Two edits [start, end, lines] from different sides touch the same thing.
function editsClash(array $a, array $b) {
    if ($a[0] === $a[1] && $b[0] === $b[1]) {
        return $a[0] === $b[0];
    }
    if ($a[0] === $a[1]) {
        return $a[0] > $b[0] && $a[0] < $b[1];
    }
    if ($b[0] === $b[1]) {
        return $b[0] > $a[0] && $b[0] < $a[1];
    }
    return $a[0] < $b[1] && $b[0] < $a[1];
}

/**
 * The edits turning $base into $new as [start, end, lines]: base lines
 * [start, end) replaced by lines. Split as finely as possible: a changed
 * block becomes single-line replacements plus at most one pure insertion or
 * deletion, placed where the paired lines are most alike.
 */
function lineEdits(array $base, array $new) {
    $edits = array();
    foreach (diffBlocks($base, $new) as list($bs, $be, $ns, $ne)) {
        $m = $be - $bs;
        $n = $ne - $ns;
        $extra = abs($n - $m);
        $pairs = min($m, $n);
        // Where the extra (inserted or deleted) lines sit inside the block.
        $bestK = 0;
        $bestScore = -1;
        for ($k = 0; $m > 0 && $n > 0 && $k <= $pairs; $k++) {
            $score = 0;
            for ($i = 0; $i < $pairs; $i++) {
                $j = $i < $k ? $i : $i + $extra;
                $score += $n > $m
                    ? similar_text($base[$bs + $i], $new[$ns + $j])
                    : similar_text($base[$bs + $j], $new[$ns + $i]);
            }
            if ($score > $bestScore) {
                $bestScore = $score;
                $bestK = $k;
            }
        }
        for ($i = 0; $i < $pairs; $i++) {
            $j = $i < $bestK ? $i : $i + $extra;
            list($b, $l) = $n > $m ? array($bs + $i, $new[$ns + $j]) : array($bs + $j, $new[$ns + $i]);
            if ($base[$b] !== $l) {
                $edits[] = array($b, $b + 1, array($l));
            }
        }
        if ($extra > 0) {
            if ($n > $m) {
                $edits[] = array($bs + $bestK, $bs + $bestK, array_slice($new, $ns + $bestK, $extra));
            }
            else {
                $edits[] = array($bs + $bestK, $bs + $bestK + $extra, array());
            }
        }
    }
    usort($edits, fn($a, $b) => array($a[0], $a[1]) <=> array($b[0], $b[1]));
    return $edits;
}

/**
 * Changed blocks between $a and $b (LCS line diff) as
 * [aStart, aEnd, bStart, bEnd].
 */
function diffBlocks(array $a, array $b) {
    $n = count($a);
    $m = count($b);
    // $len[$i][$j] = LCS length of a[i..] and b[j..].
    $len = array_fill(0, $n + 1, array_fill(0, $m + 1, 0));
    for ($i = $n - 1; $i >= 0; $i--) {
        for ($j = $m - 1; $j >= 0; $j--) {
            $len[$i][$j] = $a[$i] === $b[$j] ? $len[$i + 1][$j + 1] + 1 : max($len[$i + 1][$j], $len[$i][$j + 1]);
        }
    }
    $blocks = array();
    $i = $j = 0;
    while ($i < $n || $j < $m) {
        if ($i < $n && $j < $m && $a[$i] === $b[$j]) {
            $i++;
            $j++;
            continue;
        }
        $si = $i;
        $sj = $j;
        while (($i < $n || $j < $m) && !($i < $n && $j < $m && $a[$i] === $b[$j])) {
            if ($j >= $m || ($i < $n && $len[$i + 1][$j] >= $len[$i][$j + 1])) {
                $i++;
            }
            else {
                $j++;
            }
        }
        $blocks[] = array($si, $i, $sj, $j);
    }
    return $blocks;
}
