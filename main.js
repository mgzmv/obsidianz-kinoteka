"use strict";

const {
  Plugin,
  PluginSettingTab,
  Modal,
  Setting,
  Notice,
  requestUrl,
  normalizePath,
  TFile,
} = require("obsidian");

const PLUGIN_ID = "obsidianz-kinoteka";
const GITHUB_RAW_BASE = "https://raw.githubusercontent.com/mgzmv/obsidianz-kinoteka/main";

const DEFAULT_SETTINGS = {
  hdrezkaDomain: "https://hdrezka.name",
  moviesFolder: "Кинотека/Фильмы",
};

const HDREZKA_TYPE_MAP = {
  films: "Фильм",
  series: "Сериал",
  cartoons: "Мультфильм",
  animation: "Аниме",
};

const HDREZKA_GENRE_MAP = {
  fiction: "Фантастика",
  action: "Боевик",
  drama: "Драма",
  comedy: "Комедия",
  thriller: "Триллер",
  horror: "Ужасы",
  detective: "Детектив",
  adventures: "Приключения",
  fantasy: "Фэнтези",
  melodrama: "Мелодрама",
  biographical: "Биография",
  historical: "История",
  crime: "Криминал",
  military: "Военный",
  family: "Семейный",
  musical: "Мюзикл",
  sport: "Спорт",
  western: "Вестерн",
  documentary: "Документальный",
  foreign: "Зарубежный",
  russian: "Русский",
  cognitive: "Познавательный",
  erotic: "Эротика",
  kids: "Детский",
  standup: "Стендап",
  short: "Короткометражка",
};

function sanitizeFileName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function yamlQuote(val) {
  const s = String(val ?? "").replace(/\r?\n/g, " ").trim();
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function todayIsoDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseHdrezkaAjaxHtml(html, baseDomain) {
  const doc = new DOMParser().parseFromString(html || "", "text/html");
  const links = Array.from(doc.querySelectorAll("ul.b-search__section_list li a"));
  const results = [];

  for (const a of links) {
    let href = a.getAttribute("href") || "";
    if (!href) continue;
    if (href.startsWith("/")) {
      href = baseDomain.replace(/\/+$/, "") + href;
    }

    const entyEl = a.querySelector(".enty");
    const title = entyEl ? entyEl.textContent.trim() : "";
    if (!title) continue;

    const ratingEl = a.querySelector(".rating i");
    const ratingTitle = (ratingEl && ratingEl.getAttribute("title")) || "";
    const ratingVal = ratingEl ? parseFloat(ratingEl.textContent.trim()) : NaN;
    const imdbFromSearch = !isNaN(ratingVal) && /imdb/i.test(ratingTitle) ? ratingVal : null;

    const clone = a.cloneNode(true);
    const cEnty = clone.querySelector(".enty");
    if (cEnty) cEnty.remove();
    const cRating = clone.querySelector(".rating");
    if (cRating) cRating.remove();
    const extraText = clone.textContent.trim();

    let year = null;
    let origTitle = "";
    const parenMatch = extraText.match(/^\((.*)\)$/);
    const inner = parenMatch ? parenMatch[1].trim() : extraText.replace(/^[(\s]+|[)\s]+$/g, "");

    if (inner) {
      const yearMatch = inner.match(/\b(19\d{2}|20\d{2})\b/);
      if (yearMatch) {
        year = parseInt(yearMatch[1], 10);
      }
      const parts = inner
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const nonMetaParts = parts.filter(
        (p) =>
          !/^(19\d{2}|20\d{2})(\s*-\s*.*)?$/.test(p) &&
          !/^(сериал|мультфильм|аниме|фильм|тв|шоу)$/i.test(p)
      );
      if (nonMetaParts.length > 0) {
        origTitle = nonMetaParts.join(", ");
      }
    }

    let type = "Фильм";
    let genre = "";
    try {
      const u = new URL(href);
      const segs = u.pathname.split("/").filter(Boolean);
      if (segs.length >= 1 && HDREZKA_TYPE_MAP[segs[0]]) {
        type = HDREZKA_TYPE_MAP[segs[0]];
      }
      if (segs.length >= 2 && HDREZKA_GENRE_MAP[segs[1]]) {
        genre = HDREZKA_GENRE_MAP[segs[1]];
      }
    } catch {}

    results.push({
      title,
      origTitle,
      year,
      type,
      genre,
      imdbRating: imdbFromSearch,
      hdrezkaUrl: href,
      rawMeta: inner,
    });
  }

  return results;
}

class AddMovieModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.selected = null;
    this.myRating = 8;
    this.status = "Просмотрено";
    this.watchedDate = todayIsoDate();
    this.reviewText = "";
    this.searchTimer = null;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("kinoteka-movie-modal");

    contentEl.createEl("h2", { text: "🎬 Добавить фильм или сериал (HDRezka)" });

    const searchRow = contentEl.createDiv({ cls: "kinoteka-search-row" });
    const searchInput = searchRow.createEl("input", {
      type: "text",
      cls: "kinoteka-search-input",
      placeholder: "Введите название (например: Интерстеллар, Джентльмены)...",
    });

    const searchBtn = searchRow.createEl("button", { text: "Найти" });

    const resultsContainer = contentEl.createDiv({ cls: "kinoteka-results-list" });
    resultsContainer.style.display = "none";

    const formSection = contentEl.createDiv({ cls: "kinoteka-form-section" });
    formSection.style.display = "none";

    const selectedHeader = formSection.createEl("div", {
      cls: "kinoteka-selected-box",
    });

    new Setting(formSection).setName("Статус").addDropdown((dd) => {
      dd.addOption("Просмотрено", "✅ Просмотрено");
      dd.addOption("Любимое", "🏆 Любимое");
      dd.addOption("Смотрю", "▶️ Смотрю сейчас");
      dd.addOption("Хочу посмотреть", "🎯 Хочу посмотреть");
      dd.addOption("Брошено", "⏹ Брошено");
      dd.setValue(this.status);
      dd.onChange((val) => {
        this.status = val;
        if (val === "Хочу посмотреть") {
          this.myRating = null;
          renderRatingButtons();
        } else if (this.myRating === null) {
          this.myRating = 8;
          renderRatingButtons();
        }
      });
    });

    formSection.createEl("div", {
      text: "Моя оценка:",
      attr: { style: "font-weight: 600; margin-top: 8px;" },
    });
    const ratingGrid = formSection.createDiv({ cls: "kinoteka-rating-grid" });

    const renderRatingButtons = () => {
      ratingGrid.empty();
      const noneBtn = ratingGrid.createEl("button", {
        text: "Без оценки",
        cls: "kinoteka-rating-btn" + (this.myRating === null ? " is-active" : ""),
      });
      noneBtn.onclick = () => {
        this.myRating = null;
        renderRatingButtons();
      };

      for (let r = 1; r <= 10; r++) {
        const b = ratingGrid.createEl("button", {
          text: String(r),
          cls: "kinoteka-rating-btn" + (this.myRating === r ? " is-active" : ""),
        });
        b.onclick = () => {
          this.myRating = r;
          renderRatingButtons();
        };
      }
    };
    renderRatingButtons();

    new Setting(formSection).setName("Дата просмотра").addText((txt) => {
      txt.inputEl.type = "date";
      txt.setValue(this.watchedDate);
      txt.onChange((v) => {
        this.watchedDate = v || todayIsoDate();
      });
    });

    formSection.createEl("div", {
      text: "Мои впечатления / заметка (необязательно):",
      attr: { style: "font-weight: 600; margin-top: 6px;" },
    });
    const reviewArea = formSection.createEl("textarea", {
      cls: "kinoteka-review-area",
      placeholder: "Чем запомнился фильм, любимый момент...",
    });
    reviewArea.addEventListener("input", () => {
      this.reviewText = reviewArea.value;
    });

    const saveBtn = formSection.createEl("button", {
      text: "✅ Сохранить в Кинотеку",
      cls: "mod-cta",
      attr: { style: "width: 100%; padding: 10px; font-size: 1em;" },
    });

    const selectMovie = (item, rowEl) => {
      this.selected = item;
      Array.from(resultsContainer.querySelectorAll(".kinoteka-result-item")).forEach((el) =>
        el.removeClass("is-selected")
      );
      rowEl.addClass("is-selected");

      selectedHeader.empty();
      selectedHeader.createEl("div", {
        text: `${item.title} ${item.year ? `(${item.year})` : ""}`,
        attr: { style: "font-weight: 700; font-size: 1.05em;" },
      });
      selectedHeader.createEl("div", {
        text: [
          item.type,
          item.genre,
          item.origTitle,
          item.imdbRating ? `IMDb ${item.imdbRating}` : "",
        ]
          .filter(Boolean)
          .join(" • "),
        attr: { style: "color: var(--text-muted); font-size: 0.88em; margin-top: 2px;" },
      });
      formSection.style.display = "block";
    };

    const runSearch = async () => {
      const q = searchInput.value.trim();
      if (q.length < 2) return;
      searchBtn.disabled = true;
      searchBtn.textContent = "Поиск...";
      resultsContainer.style.display = "block";
      resultsContainer.empty();
      resultsContainer.createDiv({
        text: "Ищем на HDRezka...",
        attr: { style: "padding: 12px; color: var(--text-muted);" },
      });

      try {
        const items = await this.plugin.searchHdrezka(q);
        resultsContainer.empty();
        if (!items.length) {
          resultsContainer.createDiv({
            text: "Ничего не найдено. Попробуйте уточнить название.",
            attr: { style: "padding: 12px; color: var(--text-muted);" },
          });
          return;
        }

        items.forEach((item, idx) => {
          const row = resultsContainer.createDiv({ cls: "kinoteka-result-item" });
          const left = row.createDiv();
          left.createDiv({ cls: "kinoteka-result-title", text: item.title });
          left.createDiv({
            cls: "kinoteka-result-sub",
            text: [item.type, item.genre, item.origTitle, item.year]
              .filter(Boolean)
              .join(" • "),
          });
          if (item.imdbRating) {
            row.createSpan({ cls: "kinoteka-imdb-badge", text: `IMDb ${item.imdbRating}` });
          }
          row.onclick = () => selectMovie(item, row);
          if (idx === 0) selectMovie(item, row);
        });
      } catch (err) {
        resultsContainer.empty();
        resultsContainer.createDiv({
          text: `Ошибка поиска HDRezka: ${err.message || err}`,
          attr: { style: "padding: 12px; color: var(--color-red);" },
        });
      } finally {
        searchBtn.disabled = false;
        searchBtn.textContent = "Найти";
      }
    };

    searchBtn.onclick = runSearch;
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        runSearch();
      }
    });
    searchInput.addEventListener("input", () => {
      if (this.searchTimer) clearTimeout(this.searchTimer);
      if (searchInput.value.trim().length >= 3) {
        this.searchTimer = setTimeout(runSearch, 450);
      }
    });

    saveBtn.onclick = async () => {
      if (!this.selected) return;
      saveBtn.disabled = true;
      saveBtn.textContent = "Подтягиваем IMDb, постер и описание...";
      try {
        const file = await this.plugin.createMovieCardFromItem(this.selected, {
          status: this.status,
          myRating: this.myRating,
          watchedDate: this.watchedDate,
          review: this.reviewText,
          openAfter: true,
        });
        new Notice(`🎬 Добавлено в Кинотеку: ${file.basename}`);
        this.close();
      } catch (err) {
        new Notice(`Ошибка сохранения: ${err.message || err}`, 6000);
        saveBtn.disabled = false;
        saveBtn.textContent = "✅ Сохранить в Кинотеку";
      }
    };

    setTimeout(() => searchInput.focus(), 50);
  }

  onClose() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.contentEl.empty();
  }
}

class ObsidianzKinotekaPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.addRibbonIcon(
      "clapperboard",
      "Кинотека: Добавить фильм / сериал из HDRezka",
      () => {
        new AddMovieModal(this.app, this).open();
      }
    );

    this.addCommand({
      id: "add-movie",
      name: "🎬 Добавить фильм или сериал в Кинотеку (поиск HDRezka)",
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "m" }],
      callback: () => {
        new AddMovieModal(this.app, this).open();
      },
    });

    const openModalHandler = () => new AddMovieModal(this.app, this).open();
    this.registerObsidianProtocolHandler("kinoteka-add", openModalHandler);
    this.registerObsidianProtocolHandler("obsidianz-add-movie", openModalHandler);

    this.addSettingTab(new KinotekaSettingTab(this.app, this));

    const injectBaseButtons = () => {
      const toolbars = document.querySelectorAll(".bases-toolbar");
      toolbars.forEach((tb) => {
        const existingBtn = tb.querySelector(".kinoteka-hdrezka-toolbar-btn");
        const leafEl = tb.closest(".workspace-leaf-content");
        const embedEl = tb.closest(".internal-embed");
        const titleText = (
          embedEl
            ? embedEl.getAttribute("src") || ""
            : leafEl?.querySelector(".view-header-title")?.textContent || ""
        ).toLowerCase();
        const isMovieBase =
          titleText.includes("кино") ||
          titleText.includes("фильм") ||
          titleText.includes("movie");

        if (!isMovieBase) {
          if (existingBtn) existingBtn.remove();
          return;
        }
        if (existingBtn) return;

        const btn = document.createElement("div");
        btn.className = "bases-toolbar-item kinoteka-hdrezka-toolbar-btn";
        btn.textContent = "🎬 + HDRezka";
        btn.title = "Найти и добавить фильм или сериал из HDRezka";
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          new AddMovieModal(this.app, this).open();
        });
        tb.appendChild(btn);
      });
    };

    this.registerEvent(
      this.app.workspace.on("layout-change", () => setTimeout(injectBaseButtons, 150))
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => setTimeout(injectBaseButtons, 150))
    );
    this.registerInterval(window.setInterval(injectBaseButtons, 2000));

    this.app.workspace.onLayoutReady(() => {
      setTimeout(injectBaseButtons, 300);
    });
  }

  onunload() {
    document
      .querySelectorAll(".kinoteka-hdrezka-toolbar-btn")
      .forEach((el) => el.remove());
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) || {});
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async ensureLocalFolder(folderPath) {
    const clean = folderPath ? normalizePath(folderPath) : "";
    if (!clean || clean === ".") return;
    const parts = clean.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        try {
          await this.app.vault.createFolder(cur);
        } catch {}
      }
    }
  }

  async searchHdrezka(query) {
    const domain = (this.settings.hdrezkaDomain || "https://hdrezka.name")
      .trim()
      .replace(/\/+$/, "");
    const res = await requestUrl({
      url: `${domain}/engine/ajax/search.php`,
      method: "POST",
      contentType: "application/x-www-form-urlencoded; charset=UTF-8",
      headers: { "X-Requested-With": "XMLHttpRequest" },
      body: new URLSearchParams({ q: query.trim() }).toString(),
      throw: false,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status} от ${domain}`);
    }
    return parseHdrezkaAjaxHtml(res.text || "", domain);
  }

  async enrichMovieMetadata(item) {
    let poster = "";
    let cast = "";
    let imdbId = "";
    let imdbRating = item.imdbRating || null;
    let director = "";
    let runtime = "";
    let synopsis = "";

    const primaryLookup = (item.origTitle || item.title || "").split("/")[0].trim();

    const imdbTask = (async () => {
      if (!primaryLookup) return;
      const slug = encodeURIComponent(primaryLookup.toLowerCase());
      const res = await requestUrl({
        url: `https://v3.sg.media-imdb.com/suggestion/x/${slug}.json`,
        method: "GET",
        throw: false,
      });
      if (res.status >= 200 && res.status < 300 && res.json && Array.isArray(res.json.d)) {
        const candidates = res.json.d.filter((d) => d && d.id && d.id.startsWith("tt"));
        let best = null;
        if (item.year) {
          best =
            candidates.find((d) => Number(d.y) === Number(item.year)) ||
            candidates.find((d) => Math.abs(Number(d.y || 0) - Number(item.year)) <= 1);
        }
        if (!best && candidates.length > 0) best = candidates[0];
        if (best) {
          if (best.i && best.i.imageUrl) {
            poster = best.i.imageUrl.replace(/\._V1_.*\.jpg$/i, "._V1_QL85_UX600_.jpg");
          }
          cast = best.s || "";
          imdbId = best.id || "";
        }
      }

      if (imdbId) {
        const tryKinds =
          item.type === "Сериал" ? ["series", "movie"] : ["movie", "series"];
        for (const kind of tryKinds) {
          const metaRes = await requestUrl({
            url: `https://v3-cinemeta.strem.io/meta/${kind}/${encodeURIComponent(imdbId)}.json`,
            method: "GET",
            throw: false,
          });
          if (metaRes.status === 200 && metaRes.json && metaRes.json.meta) {
            const m = metaRes.json.meta;
            if (m.imdbRating && !isNaN(parseFloat(m.imdbRating))) {
              imdbRating = parseFloat(m.imdbRating);
            }
            if (Array.isArray(m.director) && m.director.length > 0) {
              director = m.director.join(", ");
            }
            if (m.runtime) {
              runtime = String(m.runtime).replace(/\s*min$/i, " мин");
            }
            break;
          }
        }
      }
    })();

    const wikiTask = (async () => {
      const q = `${item.title} ${item.year || ""} ${
        item.type === "Сериал" ? "сериал" : item.type === "Мультфильм" ? "мультфильм" : "фильм"
      }`.trim();
      const url =
        `https://ru.wikipedia.org/w/api.php?action=query&generator=search` +
        `&gsrsearch=${encodeURIComponent(q)}&gsrlimit=1` +
        `&prop=pageimages|extracts&piprop=thumbnail&pithumbsize=600` +
        `&exintro=1&explaintext=1&format=json&origin=*`;
      const res = await requestUrl({ url, method: "GET", throw: false });
      if (res.status >= 200 && res.status < 300 && res.json?.query?.pages) {
        const pages = Object.values(res.json.query.pages);
        if (pages.length > 0 && pages[0]) {
          const p = pages[0];
          if (p.extract) {
            synopsis = p.extract.trim().split(/\n+/).slice(0, 2).join("\n\n");
          }
          if (!poster && p.thumbnail && p.thumbnail.source) {
            poster = p.thumbnail.source;
          }
        }
      }
    })();

    await Promise.allSettled([imdbTask, wikiTask]);
    return { poster, cast, imdbId, imdbRating, director, runtime, synopsis };
  }

  async createMovieCardFromItem(item, opts = {}) {
    const status = opts.status || "Просмотрено";
    const myRating =
      opts.myRating !== undefined ? opts.myRating : status === "Хочу посмотреть" ? null : null;
    const watchedDate =
      status === "Хочу посмотреть" ? "" : opts.watchedDate || todayIsoDate();
    const review = (opts.review || "").trim();

    const extra = await this.enrichMovieMetadata(item);
    const folder = normalizePath(this.settings.moviesFolder || "Кинотека/Фильмы");
    await this.ensureLocalFolder(folder);

    const safeBase = sanitizeFileName(`${item.title}${item.year ? ` (${item.year})` : ""}`);
    const filePath = normalizePath(`${folder}/${safeBase}.md`);

    const yamlLines = [
      "---",
      `title: ${yamlQuote(item.title)}`,
      `original_title: ${yamlQuote(item.origTitle || "")}`,
      `type: ${yamlQuote(item.type || "Фильм")}`,
      `genre: ${yamlQuote(item.genre || "")}`,
      item.year ? `year: ${item.year}` : `year: `,
      `director: ${yamlQuote(extra.director || "")}`,
      `runtime: ${yamlQuote(extra.runtime || "")}`,
      `status: ${yamlQuote(status)}`,
      myRating !== null && myRating !== "" ? `my_rating: ${Number(myRating)}` : `my_rating: `,
      extra.imdbRating !== null && extra.imdbRating !== undefined
        ? `imdb_rating: ${Number(extra.imdbRating)}`
        : `imdb_rating: `,
      watchedDate ? `watched_date: ${watchedDate}` : `watched_date: `,
      `poster: ${yamlQuote(extra.poster || "")}`,
      `hdrezka_url: ${yamlQuote(item.hdrezkaUrl || "")}`,
      `cast: ${yamlQuote(extra.cast || "")}`,
      "tags:",
      "  - кино",
      `  - ${(item.type || "фильм").toLowerCase()}`,
      "---",
    ];

    const badges = [
      item.type ? `**${item.type}**` : "",
      item.genre ? item.genre : "",
      item.year ? `${item.year}` : "",
      extra.runtime ? extra.runtime : "",
      extra.imdbRating ? `IMDb: **${extra.imdbRating}**` : "",
      myRating !== null && myRating !== "" ? `Моя оценка: **⭐ ${myRating}/10**` : "",
    ]
      .filter(Boolean)
      .join(" • ");

    const bodyLines = [
      "",
      `# ${item.title}${item.year ? ` (${item.year})` : ""}`,
      "",
      badges,
      "",
      item.hdrezkaUrl ? `▶️ **[Смотреть на HDRezka](${item.hdrezkaUrl})**` : "",
      extra.director ? `\n**Режиссёр:** ${extra.director}` : "",
      extra.cast ? `\n**В ролях:** ${extra.cast}` : "",
      extra.poster ? `\n![Постер|240](${extra.poster})` : "",
      "",
    ];

    if (extra.synopsis) {
      bodyLines.push("> [!abstract] Описание");
      for (const line of extra.synopsis.split("\n")) {
        bodyLines.push(`> ${line}`);
      }
      bodyLines.push("");
    }

    bodyLines.push("## 💬 Мои впечатления");
    bodyLines.push("");
    bodyLines.push(review || "_Добавьте сюда свои мысли после просмотра..._");
    bodyLines.push("");

    const fullContent = yamlLines.join("\n") + bodyLines.join("\n");

    let targetFile = this.app.vault.getAbstractFileByPath(filePath);
    if (targetFile && targetFile instanceof TFile) {
      await this.app.vault.modify(targetFile, fullContent);
    } else {
      targetFile = await this.app.vault.create(filePath, fullContent);
    }

    if (opts.openAfter && targetFile instanceof TFile) {
      const leaf = this.app.workspace.getLeaf(false);
      if (leaf) await leaf.openFile(targetFile);
    }

    return targetFile;
  }

  async addMovieByQuery(query, opts = {}) {
    const items = await this.searchHdrezka(query);
    if (!items.length) throw new Error(`На HDRezka не найдено: ${query}`);
    const chosen = opts.year
      ? items.find((i) => Number(i.year) === Number(opts.year)) || items[0]
      : items[0];
    const file = await this.createMovieCardFromItem(chosen, opts);
    return { path: file.path, chosen };
  }

  async selfUpdateFromGitHub() {
    const bust = `?t=${Date.now()}`;
    const manRes = await requestUrl({
      url: `${GITHUB_RAW_BASE}/manifest.json${bust}`,
      method: "GET",
      throw: false,
    });
    if (manRes.status !== 200 || !manRes.text) {
      throw new Error(`Не удалось проверить версию на GitHub (HTTP ${manRes.status})`);
    }
    const remoteManifest = JSON.parse(manRes.text);
    const [jsRes, cssRes] = await Promise.all([
      requestUrl({ url: `${GITHUB_RAW_BASE}/main.js${bust}`, method: "GET", throw: false }),
      requestUrl({ url: `${GITHUB_RAW_BASE}/styles.css${bust}`, method: "GET", throw: false }),
    ]);
    if (jsRes.status !== 200 || !jsRes.text) {
      throw new Error(`Не удалось скачать main.js (HTTP ${jsRes.status})`);
    }

    const pluginDir = normalizePath(`${this.app.vault.configDir}/plugins/${PLUGIN_ID}`);
    await this.app.vault.adapter.write(`${pluginDir}/manifest.json`, manRes.text);
    await this.app.vault.adapter.write(`${pluginDir}/main.js`, jsRes.text);
    if (cssRes.status === 200 && cssRes.text) {
      await this.app.vault.adapter.write(`${pluginDir}/styles.css`, cssRes.text);
    }

    new Notice(`Кинотека обновлена до версии ${remoteManifest.version}! Перезапуск...`);
    setTimeout(async () => {
      await this.app.plugins.disablePlugin(PLUGIN_ID);
      await this.app.plugins.enablePlugin(PLUGIN_ID);
    }, 300);
    return remoteManifest.version;
  }
}

class KinotekaSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "🎬 Obsidianz Кинотека (HDRezka + IMDb)" });

    new Setting(containerEl)
      .setName("Действия")
      .setDesc(`Версия плагина: ${this.plugin.manifest.version}`)
      .addButton((btn) =>
        btn
          .setButtonText("🎬 Добавить фильм")
          .setCta()
          .onClick(() => {
            new AddMovieModal(this.app, this.plugin).open();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("🔄 Обновить плагин").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("Проверка...");
          try {
            await this.plugin.selfUpdateFromGitHub();
          } catch (e) {
            new Notice(`Ошибка обновления: ${e.message || e}`, 6000);
            btn.setDisabled(false);
            btn.setButtonText("🔄 Обновить плагин");
          }
        })
      );

    new Setting(containerEl)
      .setName("Зеркало HDRezka")
      .setDesc("Рабочий адрес сайта для быстрого поиска (по умолчанию https://hdrezka.name)")
      .addText((text) =>
        text
          .setPlaceholder("https://hdrezka.name")
          .setValue(this.plugin.settings.hdrezkaDomain)
          .onChange(async (val) => {
            this.plugin.settings.hdrezkaDomain = val.trim() || "https://hdrezka.name";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Папка для карточек фильмов")
      .setDesc("Куда сохранять добавленные фильмы и сериалы")
      .addText((text) =>
        text
          .setPlaceholder("Кинотека/Фильмы")
          .setValue(this.plugin.settings.moviesFolder)
          .onChange(async (val) => {
            this.plugin.settings.moviesFolder = val.trim() || "Кинотека/Фильмы";
            await this.plugin.saveSettings();
          })
      );
  }
}

module.exports = ObsidianzKinotekaPlugin;
