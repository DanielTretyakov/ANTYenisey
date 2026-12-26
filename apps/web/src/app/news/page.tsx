'use client';

import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { NEWS_SECTION_LABELS, type NewsFeed, type NewsItem, type NewsSection } from '@yenisey/types';
import { AppShell } from '@/components/layout/AppShell';
import { NewsRow } from '@/components/news/NewsParts';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card, CardBody } from '@/components/ui/Card';
import { CompactSelect } from '@/components/ui/CompactSelect';
import { Tab } from '@/components/ui/Tab';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/useSession';

const PAGE = 20;

/**
 * Новости платформы (решение владельца от 26.09.2026): «Общие»,
 * «Обновления», «Для клубов». Открыты без входа; «Для клубов» сервер отдаёт
 * только сотрудникам клубов — вкладку рисуем, только если он её прислал.
 *
 * Раздел — в адресе (`?section=UPDATES`), чтобы на него можно было дать
 * ссылку. Читается из `window.location` в эффекте, как выбор «за кого»: без
 * `useSearchParams` и границы Suspense.
 */
export default function NewsPage() {
  const session = useSession();
  const [section, setSection] = useState<NewsSection | null | undefined>(undefined);
  const [feed, setFeed] = useState<NewsFeed | null>(null);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const feedRequest = useRef<object | null>(null);

  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('section');
    setSection(wanted && wanted in NEWS_SECTION_LABELS ? (wanted as NewsSection) : null);
  }, []);

  // Сессия меняет видимые разделы: вошедший сотрудник видит «Для клубов».
  const viewer = session.status === 'ready' ? session.user.id : session.status;

  useLayoutEffect(() => {
    if (section === undefined || viewer === 'loading') return;

    const request = {};
    feedRequest.current = request;
    setFeed(null);
    setMore(false);
    setLoadingMore(false);
    setError(null);

    api
      .news({ section: section ?? undefined, limit: PAGE })
      .then((loaded) => {
        if (feedRequest.current !== request) return;
        setFeed(loaded);
        setMore(loaded.items.length === PAGE);
      })
      .catch((cause: unknown) => {
        if (feedRequest.current === request) {
          setError(cause instanceof ApiError ? cause.message : 'Сервис недоступен');
        }
      });

    return () => {
      feedRequest.current = null;
    };
  }, [section, viewer]);

  function choose(next: NewsSection | null): void {
    setSection(next);
    const url = new URL(window.location.href);
    if (next) url.searchParams.set('section', next);
    else url.searchParams.delete('section');
    window.history.replaceState(null, '', url);
  }

  async function loadMore(): Promise<void> {
    const request = feedRequest.current;
    const last = feed?.items.at(-1);
    if (!request || !feed || !last?.publishedAt || loadingMore) return;

    setLoadingMore(true);

    try {
      const next = await api.news({
        section: section ?? undefined,
        limit: PAGE,
        before: last.publishedAt,
      });
      if (feedRequest.current !== request) return;
      setFeed({ ...feed, items: [...feed.items, ...next.items] });
      setMore(next.items.length === PAGE);
    } catch (cause) {
      if (feedRequest.current === request) {
        setError(cause instanceof ApiError ? cause.message : 'Сервис недоступен');
      }
    } finally {
      if (feedRequest.current === request) setLoadingMore(false);
    }
  }

  const owner = session.status === 'ready' && session.user.platformOwner;

  return (
    <AppShell
      actions={
        owner ? (
          <Link href="/news/editor">
            <Button variant="secondary" size="sm">
              Редактор
            </Button>
          </Link>
        ) : undefined
      }
    >
      <h1 className="mb-2 text-[1.75rem]">Новости платформы</h1>
      <p className="mb-6 max-w-2xl text-[0.9375rem] text-text-muted">
        Что нового в КНТ: общие новости, обновления сайта, а для сотрудников клубов — изменения в работе клуба.
      </p>

      {/* На телефоне — список разделов (решение от 03.10.2026). */}
      <CompactSelect
        label="Раздел"
        value={section ?? ''}
        options={[
          { value: '', label: 'Все' },
          ...(feed?.sections ?? []).map((item) => ({ value: item, label: NEWS_SECTION_LABELS[item] })),
        ]}
        onChange={(value) => choose((feed?.sections ?? []).find((item) => item === value) ?? null)}
        className="mb-5 sm:hidden"
      />

      <div className="mb-5 hidden flex-wrap gap-1.5 sm:flex" role="group" aria-label="Раздел новостей">
        <Tab active={section === null} onClick={() => choose(null)}>
          Все
        </Tab>
        {(feed?.sections ?? []).map((item) => (
          <Tab key={item} active={section === item} onClick={() => choose(item)}>
            {NEWS_SECTION_LABELS[item]}
          </Tab>
        ))}
      </div>

      {error && <Alert>{error}</Alert>}

      <Card>
        <CardBody>
          {feed === null && !error && <p className="py-4 text-[0.9375rem] text-text-muted">Загружаем…</p>}

          {feed !== null && feed.items.length === 0 && (
            <p className="py-4 text-[0.9375rem] text-text-muted">Здесь пока ничего нет.</p>
          )}

          {feed !== null && feed.items.length > 0 && (
            <ul className="-mt-5 [&>li:last-child]:border-b-0">
              {feed.items.map((item: NewsItem) => (
                <NewsRow key={item.id} item={item} />
              ))}
            </ul>
          )}

          {more && (
            <div className="mt-5">
              <Button type="button" variant="secondary" pending={loadingMore} onClick={() => void loadMore()}>
                Показать ещё
              </Button>
            </div>
          )}
        </CardBody>
      </Card>
    </AppShell>
  );
}
