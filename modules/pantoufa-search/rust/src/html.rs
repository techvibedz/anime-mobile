//! Static HTML only. Keep source order and return undecoded captures so URL
//! resolution, entity decoding and episode numbering stay with the app.
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

// The original JavaScript patterns use ASCII word boundaries and dot-all bodies.
macro_rules! pattern {
    ($s:literal) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| {
            let pattern = $s
                .replace(r"\b", r"(?-u:\b)")
                .replace(r"\s", r"[[\s--\x85]\u{feff}]");
            Regex::new(&pattern).expect("static extraction pattern")
        });
        &*RE
    }};
}

fn first<'a>(re: &Regex, html: &'a str) -> Option<&'a str> {
    Some(re.captures(html)?.get(1)?.as_str())
}

fn cards(html: &str, wit: bool) -> Vec<Value> {
    let mut rows = Vec::new();
    if wit {
        let anchors = pattern!(
            r#"(?is)<a\b[^>]*href=["']([^"']*/(?:anime|movie)/[^"']+)["'][^>]*>(.*?)</a>"#
        );
        for card in anchors.captures_iter(html) {
            let body = &card[2];
            let Some(title) = first(pattern!(r"(?is)<h3[^>]*>(.*?)</h3>"), body) else {
                continue;
            };
            let Some(image) = first(
                pattern!(r#"(?i)<img[^>]*\bsrc=["']([^"']+)["'][^>]*>"#),
                body,
            ) else {
                continue;
            };
            let badges: Vec<_> = pattern!(r"(?is)<div[^>]*\btop-(?:2|3)\b[^>]*>(.*?)</div>")
                .captures_iter(body)
                .map(|m| m[1].to_owned())
                .collect();
            rows.push(json!([card[1], title, image, null, null, badges]));
        }
    }
    for block in html.split("anime-card-container").skip(1) {
        let Some(link) = pattern!(r#"(?is)anime-card-title[^>]*>\s*<h3[^>]*>\s*<a[^>]*href=["']([^"']+)["'][^>]*>(.*?)</a>"#).captures(block) else {continue};
        let image = first(
            pattern!(
                r#"(?i)<img[^>]*\b(?:data-src|data-original|data-image|src)=["']([^"']+)["']"#
            ),
            block,
        );
        let kind = first(
            pattern!(r"(?is)anime-card-type[^>]*>\s*<a[^>]*>(.*?)</a>"),
            block,
        );
        let status = first(
            pattern!(r"(?is)anime-card-status[^>]*>\s*<a[^>]*>(.*?)</a>"),
            block,
        );
        rows.push(json!([link[1], link[2], image, kind, status, null]));
    }
    rows
}

fn episodes(mut html: &str) -> Vec<Value> {
    if let Some(grid) =
        pattern!(r#"(?i)<div[^>]*class=["'][^"']*\banime-grid\b[^"']*["'][^>]*>"#).find(html)
    {
        html = &html[grid.start()..];
        if let Some(end) =
            pattern!(r#"(?i)<(?:div|nav)[^>]*class=["'][^"']*\bpagination\b"#).find(html)
        {
            html = &html[..end.start()];
        }
    }
    pattern!(r#"(?i)<a\b([^>]*\bhref=["'][^"']*/episode/[^"']+["'][^>]*)>"#)
        .captures_iter(html)
        .filter_map(|m| {
            let href = first(pattern!(r#"(?i)\bhref=["']([^"']+)["']"#), &m[1])?;
            let title = first(pattern!(r#"(?i)\btitle=["']([^"']*)["']"#), &m[1]);
            Some(json!([href, title]))
        })
        .collect()
}

pub fn extract(kind: &str, html: &str) -> Option<String> {
    let rows = match kind {
        "wit" | "up4" => cards(html, kind == "wit"),
        "images" => pattern!(r"(?i)<img\b[^>]*>")
            .find_iter(html)
            .map(|m| json!(m.as_str()))
            .collect(),
        "episodes" => episodes(html),
        "a3rbEpisodes" => pattern!(r#"(?i)/episode/([^/"'\s\\]+)/([0-9]+)"#)
            .captures_iter(&html.replace(r"\/", "/"))
            .map(|m| json!([m[1], m[2]]))
            .collect(),
        "slugs" => pattern!(r"<loc>\s*https?://anime3rb\.com/titles/([^<\s]+?)/?\s*</loc>")
            .captures_iter(html)
            .map(|m| json!(m[1]))
            .collect(),
        _ => return None,
    };
    serde_json::to_string(&rows).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes_and_preserves_order() {
        let page = r#"<a href="/episode/ad/">ad</a><div class="anime-grid"><a title="الحلقة 2" href="/episode/b/"><a href="/episode/a/"><nav class='pagination'><a href="/episode/ignored/">"#;
        assert_eq!(
            episodes(page),
            vec![
                json!(["/episode/b/", "الحلقة 2"]),
                json!(["/episode/a/", null])
            ]
        );
        assert_eq!(
            extract(
                "slugs",
                "<loc> https://anime3rb.com/titles/a/ </loc><loc>bad"
            )
            .as_deref(),
            Some(r#"["a"]"#)
        );
    }
    #[test]
    fn both_card_formats() {
        let page = r#"<A href="/movie/x"><IMG src='a'><h3>🕊️ فيلم</h3><div class="top-3">فيلم</div></a>anime-card-container<img data-src="b"><div class="anime-card-title"> <h3><a href="/anime/y">Y</a>"#;
        assert_eq!(
            cards(page, true),
            vec![
                json!(["/movie/x", "🕊️ فيلم", "a", null, null, ["فيلم"]]),
                json!(["/anime/y", "Y", "b", null, null, null])
            ]
        );
        assert_eq!(cards(page, false).len(), 1);
    }
}
