# Miki Pierniki

Strona warsztatów lukrowania pierników i pierników na zamówienie. Astro 7 z adapterem Node:
podstrony są statyczne, a terminy, formularze i panel Dominiki (`/panel`) działają na serwerze
z bazą SQLite. Wdrożenie na hosting seohost: `deploy/README.md`.

## Wersja do publikacji

Zatwierdzony wygląd strony jest zapisany pod tagiem `wersja-do-publikacji`.
[Instrukcja przekazania i wdrożenia dla Dawida](docs/wersja-do-publikacji.md).
Od 20.11.2026 `main` łączy ten wygląd z zapleczem zapisów, poczty i panelu (dawne gałęzie
`feat/frontend` i `feat/zapisy` są scalone; wygląd referencyjny został na tagu).

## Uruchomienie

```sh
npm install
npm run dev      # http://localhost:4321
npm run build    # astro check + build do dist/ (client/ statyczne, server/ Node)
MAIL_TO_FILES=1 node dist/server/entry.mjs   # zbudowana wersja (HOST, PORT z env); odwiedziny liczy dopiero deploy/start.mjs
npm run test:e2e # po buildzie: zapisy, maile, newsletter i panel na tymczasowej bazie
npm run check:launch # czego jeszcze brakuje w treści przed startem (opinie, dane firmy, prawnik)
```

Ustawienia serwera są w `.env` (wzór: `deploy/env.example`); lokalnie wszystkie są opcjonalne.
Baza tworzy się sama w `data/mikipierniki.sqlite`. W `npm run dev` bez `SMTP_HOST` maile nie wychodzą, tylko
zapisują się w `data/mail/` (tekst i HTML), więc można je obejrzeć. Zbudowana wersja robi to samo tylko
z `MAIL_TO_FILES=1`; bez niej i bez SMTP oznacza maile jako nieudane (panel to pokazuje). Panel lokalnie działa bez
hasła, na serwerze wymaga `PANEL_PASSWORD`.

**Jak działają zapisy:** Dominika dodaje w panelu termin jako *propozycję*. Odwiedzający
zaznaczają „pasuje mi” (bez płatności). Gdy zbierze się grupa, Dominika *otwiera zapisy* i jednym
przyciskiem wysyła chętnym link do rezerwacji. Rezerwacja to przelew w 3 dni albo voucher;
adres pracowni jest już w pierwszym mailu po rezerwacji. Po wpłacie Dominika klika „Opłacone”
i uczestnik dostaje potwierdzenie, a dzień przed warsztatami przypomnienie.

**Co nowego w panelu:** pierwsza zakładka (`/panel`) pokazuje na osobnych kafelkach nowe zapisy, zapytania
i potwierdzone adresy na liście powiadomień; liczba nieprzeczytanych jest przy zakładce. Przeczytane można
oznaczyć jeden wpis, cały kafelek albo wszystko; zanim znikną, przez 4 sekundy można to cofnąć. Samo
otwarcie strony nic nie oznacza, bo hasło do panelu jest wspólne. Kod: `src/server/news.ts` (kolumna `seen_at`) i `src/pages/panel/index.astro`.

**Klienci w panelu (`/panel/klienci`):** kartoteka Dominiki: firmy i osoby prywatne, ich osoby kontaktowe,
sprawy (jedno zapytanie albo zamówienie: status, kwota, termin realizacji, zadatek, następny krok) i historia
kontaktów. Następne kroki z datą są w „Do zrobienia”, a liczba zaległych i dzisiejszych przy zakładce. Zapytanie
z formularza trafia tam przyciskiem „Do klientów” w Zapytaniach: dane kontaktowe i szczegóły przepisują się do
klienta i sprawy, a w historii zostaje odnośnik (wiadomość znika z zapytaniem po 12 miesiącach). Usunięcie klienta
usuwa też jego zapytania. Klient znika 3 lata po ostatniej zmianie (polityka prywatności, punkt 5); przy
przywracaniu kopii kartoteka zostaje taka, jak jest. Kod: `src/server/crm.ts`, `src/pages/panel/klienci*`.

Wymaga Node ≥ 22.12. Podgląd sezonu: `?sezon=swieta`, `?sezon=wielkanoc`, `?sezon=rok`.

## Struktura

```
src/
  styles/tokens.css     kolory marki (tylko wersja jasna), akcent sezonowy, fonty
  styles/global.css     baza, .wrap, .section, .btn, .chip, .card, formularze, .ph (placeholder zdjęcia)
  lib/types.ts          kontrakt danych (Term, BookingRequest, InterestRequest, ...)
  lib/mock-data.ts      treści statyczne: FAQ, galeria, miejsce; opinie są nadal PRZYKŁADOWE
  lib/api.ts            dane statyczne + wysyłka formularzy z przeglądarki do /api
  server/               tylko serwer: baza (db.ts), terminy, zgłoszenia, rezerwacje, newsletter,
                        szablony maili (emails.ts), kolejka maili (mail.ts), zadania w tle (tick.ts)
  middleware.ts         hasło do panelu, ochrona formularzy przed innymi stronami, start zadań w tle
  lib/format.ts         daty po polsku, odmiana liczebników, etykiety
  lib/site.ts           dane kontaktowe, nawigacja, kalendarz sezonów
  layouts/Base.astro    <head>, SEO, nagłówek, stopka, pasek mobilny, sezon
  components/           wspólne klocki (Cookie, SectionHead, PageHead, InquiryForm, FaqList, Newsletter, ...)
  components/workshops/ TermCard, TermsList (z filtrami), SignupDialog (rezerwacja), InterestDialog (propozycje)
  components/panel/     formularz terminu i tabela kopii w panelu
  layouts/Panel.astro   układ panelu
  components/home/      sekcje strony głównej
  pages/                podstrony; api/ (formularze), panel/, newsletter/ i zapis/ (linki z maili)
deploy/                 instrukcja wdrożenia (seohost), start.mjs, cron i kopie zapasowe
scripts/e2e.mjs         test całego przepływu na zbudowanej wersji
docs/szkic.html         zatwierdzony szkic wizualny
```

## Zasady

- Kolory tylko przez tokeny z `tokens.css`, żadnych literałów w komponentach (wyjątek: ilustracje pierników).
- Strona ma jedną wersję kolorystyczną (jasną). Nie dodawaj reguł `prefers-color-scheme`.
- Dane statyczne tylko przez `src/lib/api.ts`, terminy tylko przez `src/server/terms.ts`. Strony nie importują `mock-data.ts`.
- Kod z `src/server/` nie może trafić do skryptów w przeglądarce (importuje `node:sqlite`).
- Strony renderowane na serwerze mają `export const prerender = false`. Reszta zostaje statyczna.
- Adres pracowni w mailach bierze się tylko z `STUDIO_ADDRESS` na serwerze (jedno miejsce). Regulamin i polityka go nie podają (decyzja Dominiki); mapa na stronie Kontakt zostaje, jak jest.
- Treść sezonowa: renderuj wszystkie warianty z `data-for-season="swieta"` itd., CSS pokazuje właściwy.
- Zdjęcia: do czasu prawdziwych zdjęć `<div class="ph" data-label="zdjęcie: …">` z ilustracją `<Cookie>`.
- Nowe zdjęcie: `node scripts/zdjecia.mjs <plik> <nazwa>` tworzy w `public/zdjecia` wszystkie szerokości, których używa `<Photo>`.
- Czcionki są w `public/fonts` (bez Google Fonts), deklaracje w `styles/fonts.css`.
- Teksty po polsku, w pierwszej osobie Dominiki (forma żeńska), zwracamy się do czytelnika na „Ty”.
- Każda kontrolka formularza ma stałe `id` i `<label>`.
- Mobile first, strona nie może przewijać się w poziomie przy 360 px.
