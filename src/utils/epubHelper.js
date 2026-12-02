// src/utils/epubHelper.js
// Shared helpers to reliably distinguish real multi-section e-Books from standard PDF books.

/**
 * Returns true only if epubData/pages actually contains at least one non-cover
 * e-Book section URL (firstPage, contentsPage, or at least one chapter URL).
 * Prevents standard PDF books from being misclassified as cover-only EPUBs.
 */
export function hasValidEpubSections(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (typeof data.firstPage?.url === "string" && data.firstPage.url.trim() !== "") return true;
  if (typeof data.contentsPage?.url === "string" && data.contentsPage.url.trim() !== "") return true;
  if (
    Array.isArray(data.chapters) &&
    data.chapters.some((c) => typeof c?.url === "string" && c.url.trim() !== "")
  ) {
    return true;
  }
  return false;
}

/**
 * Extracts validated epubData from a book record (DB or client model), or returns null.
 */
export function extractEpubData(book) {
  if (!book) return null;
  let candidate = null;

  if (book.epubData && typeof book.epubData === "object") {
    candidate = book.epubData;
  } else if (
    book.pages &&
    typeof book.pages === "object" &&
    !Array.isArray(book.pages) &&
    (book.pages.type === "epub" || book.pages.format === "epub" || Array.isArray(book.pages.chapters))
  ) {
    candidate = book.pages;
  } else if (typeof book.pages === "string" && book.pages.includes("epub")) {
    try {
      const parsed = JSON.parse(book.pages);
      if (parsed && typeof parsed === "object") candidate = parsed;
    } catch (_) {}
  } else if (typeof book.description === "string" && book.description.includes("__EPUB_DATA__:")) {
    try {
      const rawJson = book.description.split("__EPUB_DATA__:")[1].split("__CUSTOM_FILTERS__:")[0].trim();
      candidate = JSON.parse(rawJson);
    } catch (_) {}
  }

  return hasValidEpubSections(candidate) ? candidate : null;
}

/**
 * Normalizes a Supabase `books` row into the UI book shape.
 */
export function normalizeBookFromDb(dbBook) {
  if (!dbBook) return null;
  const epubData = extractEpubData({
    pages: dbBook.pages,
    description: dbBook.description,
  });

  const cleanDescription = (dbBook.description || "")
    .split("__CUSTOM_FILTERS__:")[0]
    .split("__EPUB_DATA__:")[0]
    .trim();

  const normalizedPages = epubData
    ? epubData
    : (Array.isArray(dbBook.pages) && dbBook.pages.length > 0
        ? dbBook.pages
        : ["This book has no content pages yet."]);

  return {
    id: dbBook.id,
    title: dbBook.title,
    author: dbBook.author,
    genre: dbBook.genre,
    pubType: dbBook.pubtype,
    publisher: dbBook.publisher,
    price: dbBook.price,
    color: dbBook.color,
    firstPublish: dbBook.firstpublish,
    copyright: dbBook.copyright,
    printIsbn: dbBook.printisbn,
    onlineIsbn: dbBook.onlineisbn,
    description: cleanDescription,
    totalPages: dbBook.totalpages,
    pages: normalizedPages,
    epubData,
    pdfUrl: dbBook.pdfurl,
    coverUrl: dbBook.coverurl,
    createdAt: dbBook.created_at || null,
    uploadedBy: dbBook.uploaded_by || null,
  };
}

export function isBookEpub(book) {
  return Boolean(extractEpubData(book));
}
