# Book Companion

A light desktop reader for PDF and EPUB books on Windows.

![Reading with the contents, a highlight and a word look-up](docs/screenshots/reading.png)

## Download

Get **BookCompanion.exe** from the [latest release](https://github.com/kamaLc73/book-companion/releases/latest) and double-click it. Nothing to install.

Windows may say the app is from an unknown publisher: choose **More info → Run anyway**.

## What it does

- Read PDFs and EPUBs, with themes, text settings and focus mode
- Double-click a word to translate and define it
- Save words and review them later
- Highlight, take notes, add bookmarks
- Read the book aloud
- Ask questions about the book so far, with no spoilers (optional, with your own AI service)
- Find free books
- Back up your whole library to one file

Press `?` in the app to see the keyboard shortcuts.

## Screenshots

| Ask about the book | Saved words |
| --- | --- |
| ![Ask tab with an answer and a chapter summary](docs/screenshots/ask.png) | ![Words tab with saved words](docs/screenshots/words.png) |

![Settings](docs/screenshots/settings.png)

*The book in the screenshots is a short sample story written for this README.*

## Build it yourself

You need [Node.js](https://nodejs.org).

```
npm install
npm start        # run the app
npm run build    # make dist/BookCompanion.exe
```
