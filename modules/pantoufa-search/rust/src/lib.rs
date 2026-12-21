//! Inputs come from normFuzzy. Only BMP characters survive, so char counts
//! agree with JavaScript UTF-16 lengths even for mixed Arabic/Latin titles.
#[cfg(feature = "android")]
mod bridge;

fn distance(a: &[char], b: &[char], cap: usize) -> usize {
    if a.len().abs_diff(b.len()) > cap {
        return cap + 1;
    }
    let mut row: Vec<_> = (0..=b.len()).collect();
    for (i, x) in a.iter().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        let mut minimum = row[0];
        for (j, y) in b.iter().enumerate() {
            let above = row[j + 1];
            let cost = (diagonal + usize::from(x != y)).min(1 + above.min(row[j]));
            row[j + 1] = cost;
            minimum = minimum.min(cost);
            diagonal = above;
        }
        // Keep the original early exit, including the uncapped final cell
        // when another cell in the last row is within the cap.
        if minimum > cap {
            return cap + 1;
        }
    }
    row[b.len()]
}

fn token_score(q: &[char], t: &[char]) -> f64 {
    if q == t {
        return 1.0;
    }
    if q.len() >= 3 && (t.starts_with(q) || q.starts_with(t)) {
        return 0.9;
    }
    let len = q.len().min(t.len());
    if len < 4 {
        return 0.0;
    }
    match distance(q, t, if len >= 6 { 2 } else { 1 }) {
        0 | 1 => 0.82,
        2 if len >= 6 => 0.66,
        _ => 0.0,
    }
}

// Mirror lib/fuzzy.ts::fuzzyScoreNormalized. Season and cutoff stay in JS.
pub fn score_batch(query: &str, titles: &str) -> Vec<f64> {
    let words: Vec<Vec<char>> = query
        .split_whitespace()
        .map(|s| s.chars().collect())
        .collect();
    let compact_query = words.concat();
    // Reuse one buffer across the catalog. Borrow tokens before removing spaces.
    let mut title = Vec::new();
    titles
        .split('\n')
        .map(|text| {
            if query.is_empty() || text.is_empty() {
                return 0.0;
            }
            if text == query {
                return 1.0;
            }
            title.clear();
            title.extend(text.chars());
            let sum: f64 = words
                .iter()
                .map(|word| {
                    title
                        .split(|c| *c == ' ')
                        .map(|candidate| token_score(word, candidate))
                        .fold(0.0, f64::max)
                })
                .sum();
            let boost = if text.starts_with(query) {
                0.1
            } else if text.contains(query) {
                0.05
            } else {
                0.0
            };
            let coverage = (sum / words.len() as f64 + boost).min(1.0);
            title.retain(|c| *c != ' ');
            let n = compact_query.len();
            let m = title.len();
            let cap = (n as f64 * 0.4).ceil() as usize;
            let compact = if n > 0 && title.windows(n).any(|part| part == compact_query) {
                0.85 + 0.1 * (n as f64 / m as f64)
            } else if n >= 4 && n.abs_diff(m) <= cap {
                1.0 - distance(&compact_query, &title, cap) as f64 / n.max(m) as f64
            } else {
                0.0
            };
            coverage.max(compact)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keeps_empty_rows_and_order() {
        assert_eq!(score_batch("ناروتو", "\nناروتو\n"), [0., 1., 0.]);
        assert_eq!(score_batch("", "abc\ndef"), [0., 0.]);
    }
    #[test]
    fn typo_and_spacing() {
        assert_eq!(score_batch("narto", "naruto"), [1. - 1. / 6.]);
        assert_eq!(score_batch("re zero", "rezero"), [0.85 + 0.1]);
    }
}
pub mod html;
pub mod ranking;
