import 'package:news_application_maker/features/news_feed/models/news_category.dart';

/// A news source: a single RSS/Atom feed scoped to one category + region.
///
/// Sources are generated from the [NewsCategory] taxonomy crossed with
/// [NewsRegion] using Google News topic feeds, which gives consistent
/// category coverage across both domestic (Korean) and international content.
class NewsSource {
  const NewsSource({
    required this.id,
    required this.name,
    required this.feedUrl,
    required this.categoryId,
    required this.region,
    this.fallbackFeedUrl,
  });

  final String id;
  final String name;
  final String feedUrl;
  final String categoryId;
  final NewsRegion region;

  /// Optional secondary feed tried when [feedUrl] fails or returns nothing.
  /// Used for top-level topics: the primary is the curated Google News topic
  /// feed; the fallback is a keyword search feed, which is lower quality but
  /// served from a different endpoint that isn't bot-blocked.
  final String? fallbackFeedUrl;

  /// Canonical Google News topic ids (the `/rss/topics/<id>` form), per region.
  ///
  /// Google now bot-blocks the legacy `/rss/headlines/section/topic/<TOPIC>`
  /// alias from datacenter IPs (it returns 302 → 503 for our crawl proxy),
  /// while the canonical `/rss/topics/<id>` form those aliases redirect to is
  /// still served normally. Using the canonical ids directly avoids the block
  /// and keeps the curated topic feed (far better than keyword search).
  static const _topicIds = <String, Map<NewsRegion, String>>{
    'NATION': {
      NewsRegion.ko: 'CAAqIQgKIhtDQkFTRGdvSUwyMHZNRFp4WkRNU0FtdHZLQUFQAQ',
      NewsRegion.intl: 'CAAqJggKIiBDQkFTRWdvSkwyMHZNRGxqTjNjd0VnVmxiaTFWVXlnQVAB',
    },
    'WORLD': {
      NewsRegion.ko: 'CAAqJggKIiBDQkFTRWdvSUwyMHZNRGx1YlY4U0FtdHZHZ0pMVWlnQVAB',
      NewsRegion.intl: 'CAAqKggKIiRDQkFTRlFvSUwyMHZNRGx1YlY4U0JXVnVMVlZUR2dKVlV5Z0FQAQ',
    },
    'BUSINESS': {
      NewsRegion.ko: 'CAAqJggKIiBDQkFTRWdvSUwyMHZNRGx6TVdZU0FtdHZHZ0pMVWlnQVAB',
      NewsRegion.intl: 'CAAqKggKIiRDQkFTRlFvSUwyMHZNRGx6TVdZU0JXVnVMVlZUR2dKVlV5Z0FQAQ',
    },
    'TECHNOLOGY': {
      NewsRegion.ko: 'CAAqJggKIiBDQkFTRWdvSUwyMHZNRGRqTVhZU0FtdHZHZ0pMVWlnQVAB',
      NewsRegion.intl: 'CAAqKggKIiRDQkFTRlFvSUwyMHZNRGRqTVhZU0JXVnVMVlZUR2dKVlV5Z0FQAQ',
    },
    'SCIENCE': {
      NewsRegion.ko: 'CAAqJggKIiBDQkFTRWdvSUwyMHZNRFp0Y1RjU0FtdHZHZ0pMVWlnQVAB',
      NewsRegion.intl: 'CAAqKggKIiRDQkFTRlFvSUwyMHZNRFp0Y1RjU0JXVnVMVlZUR2dKVlV5Z0FQAQ',
    },
    'HEALTH': {
      NewsRegion.ko: 'CAAqIQgKIhtDQkFTRGdvSUwyMHZNR3QwTlRFU0FtdHZLQUFQAQ',
      NewsRegion.intl: 'CAAqJQgKIh9DQkFTRVFvSUwyMHZNR3QwTlRFU0JXVnVMVlZUS0FBUAE',
    },
    'SPORTS': {
      NewsRegion.ko: 'CAAqJggKIiBDQkFTRWdvSUwyMHZNRFp1ZEdvU0FtdHZHZ0pMVWlnQVAB',
      NewsRegion.intl: 'CAAqKggKIiRDQkFTRlFvSUwyMHZNRFp1ZEdvU0JXVnVMVlZUR2dKVlV5Z0FQAQ',
    },
    'ENTERTAINMENT': {
      NewsRegion.ko: 'CAAqJggKIiBDQkFTRWdvSUwyMHZNREpxYW5RU0FtdHZHZ0pMVWlnQVAB',
      NewsRegion.intl: 'CAAqKggKIiRDQkFTRlFvSUwyMHZNREpxYW5RU0JXVnVMVlZUR2dKVlV5Z0FQAQ',
    },
  };

  /// Keyword-search fallback per top-level topic, by region (used only when the
  /// curated topic feed is unreachable).
  static const _topicFallbackQuery = <String, Map<NewsRegion, String>>{
    'NATION': {NewsRegion.ko: '한국 속보', NewsRegion.intl: 'South Korea'},
    'WORLD': {NewsRegion.ko: '국제 OR 세계', NewsRegion.intl: 'world'},
    'BUSINESS': {NewsRegion.ko: '경제 OR 비즈니스', NewsRegion.intl: 'business'},
    'TECHNOLOGY': {NewsRegion.ko: 'IT OR 기술', NewsRegion.intl: 'technology'},
    'SCIENCE': {NewsRegion.ko: '과학', NewsRegion.intl: 'science'},
    'HEALTH': {NewsRegion.ko: '건강 OR 의료', NewsRegion.intl: 'health'},
    'SPORTS': {NewsRegion.ko: '스포츠', NewsRegion.intl: 'sports'},
    'ENTERTAINMENT': {NewsRegion.ko: '연예 OR 엔터테인먼트', NewsRegion.intl: 'entertainment'},
  };

  static String _searchUrl(String query, NewsRegion r) =>
      'https://news.google.com/rss/search'
      '?q=${Uri.encodeQueryComponent(query)}&${r.query}';

  static String _feedUrl(NewsCategory c, NewsRegion r) {
    if (!c.isQuery) {
      final id = _topicIds[c.googleTopic]?[r];
      if (id != null) {
        return 'https://news.google.com/rss/topics/$id?${r.query}';
      }
      // Unknown topic id — fall back to the legacy alias.
      return 'https://news.google.com/rss/headlines/section/topic/'
          '${c.googleTopic}?${r.query}';
    }
    // Search-based sub-topic: pick region-appropriate keywords.
    final q = (r == NewsRegion.ko ? c.koQuery : c.enQuery) ??
        c.koQuery ??
        c.enQuery ??
        c.label;
    return _searchUrl(q, r);
  }

  static String? _fallbackUrl(NewsCategory c, NewsRegion r) {
    if (c.isQuery) return null; // search feeds have no secondary.
    final q = _topicFallbackQuery[c.googleTopic]?[r];
    return q == null ? null : _searchUrl(q, r);
  }

  static NewsSource forCategory(NewsCategory c, NewsRegion r) {
    return NewsSource(
      id: '${c.id}-${r.name}',
      name: '${c.label} · ${r.label}',
      feedUrl: _feedUrl(c, r),
      fallbackFeedUrl: _fallbackUrl(c, r),
      categoryId: c.id,
      region: r,
    );
  }

  /// Every (category × region) source.
  static List<NewsSource> get all => [
        for (final c in NewsCategory.all)
          for (final r in NewsRegion.values) forCategory(c, r),
      ];

  /// An ad-hoc search source for a free-text [query] in one region.
  static NewsSource forSearch(String query, NewsRegion r) {
    return NewsSource(
      id: 'search-${r.name}',
      name: '검색 · ${r.label}',
      feedUrl: 'https://news.google.com/rss/search'
          '?q=${Uri.encodeQueryComponent(query)}&${r.query}',
      categoryId: 'search',
      region: r,
    );
  }

  /// Sources for one category, optionally filtered to a single region.
  static List<NewsSource> forCategoryId(String categoryId, {NewsRegion? region}) {
    final c = NewsCategory.byId(categoryId);
    if (c == null) return const [];
    return [
      for (final r in NewsRegion.values)
        if (region == null || region == r) forCategory(c, r),
    ];
  }
}
