use crate::score_batch;
use std::collections::HashMap;

// Labels, exclusion rules and the first item's metadata stay in TypeScript.
// Return IDs in stable score/year order, keeping the first appearance for ties.
type Seed = (f64, Vec<(u32, f64, i32)>);
fn recommendations(seeds: Vec<Seed>) -> Vec<(u32, f64)> {
    let mut positions = HashMap::new();
    let mut ranked: Vec<(u32, f64, i32)> = Vec::new();
    for (weight, batch) in seeds {
        let top = batch.iter().fold(1.0_f64, |a, item| a.max(item.1));
        for (id, rating, year) in batch {
            let i = *positions.entry(id).or_insert_with(|| {
                ranked.push((id, 0.0, year));
                ranked.len() - 1
            });
            ranked[i].1 += rating.max(0.0) / top * weight;
        }
    }
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then(b.2.cmp(&a.2)));
    ranked
        .into_iter()
        .map(|(id, score, _)| (id, score))
        .collect()
}

pub fn compute(kind: &str, input: &str) -> Option<String> {
    match kind {
        "recommendations" => {
            serde_json::to_string(&recommendations(serde_json::from_str(input).ok()?)).ok()
        }
        "pairs" => {
            let pairs: Vec<(String, String)> = serde_json::from_str(input).ok()?;
            let scores: Vec<_> = pairs.iter().map(|(a, b)| score_batch(a, b)[0]).collect();
            serde_json::to_string(&scores).ok()
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn merges_and_breaks_ties_by_first_year() {
        let batches = vec![
            (1., vec![(1, 4., 2010), (2, 2., 2020), (3, -1., 2021)]),
            (0.5, vec![(2, 3., 2000)]),
        ];
        assert_eq!(recommendations(batches), vec![(2, 1.), (1, 1.), (3, 0.)]);
        assert_eq!(
            compute("pairs", r#"[["one","one"],["","a"]]"#).as_deref(),
            Some("[1.0,0.0]")
        );
    }
}
