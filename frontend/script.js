// Constants & Configuration
var API_BASE = window.location.origin;
var AUTO_REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1000; // Recarrega a página a cada 2 horas para liberar RAM/GC
var FRONTEND_RSS_CACHE_TTL_MS = 5 * 60 * 1000;     // Cache local de 5 min para feeds RSS

var CATEGORIAS = [
  { label: 'Avisos da Escola', isAvisos: true },
  { label: 'TecMundo', url: 'https://rss.tecmundo.com.br/feed' },
  { label: 'Olhar Digital', url: 'https://olhardigital.com.br/rss' },
  { label: 'Canaltech', url: 'https://canaltech.com.br/rss/' }
];

var HORARIOS = [
  { hora: '07:00', tipo: 'entrada', nome: 'Entrada' },
  { hora: '09:15', tipo: 'cafe', nome: 'Café da Manhã' },
  { hora: '11:00', tipo: 'almoco', nome: 'Almoço' },
  { hora: '14:15', tipo: 'cafe', nome: 'Café da Tarde' },
  { hora: '16:00', tipo: 'saida', nome: 'Saída' }
];

var ICONES = {
  entrada: '🔔', cafe: '☕', almoco: '🍽️', saida: '🚪'
};

var AUDIO_MAP = {
  cafe: function (nome) { return nome === 'Café da Manhã' ? 'cafe_google.mp3' : 'Quero café - AtilaKw Remix.mp3'; },
  almoco: function () { return 'taNaHoraDoPaPa.mp3'; }
};

// Global State
var serverTimeOffset = 0;
var alarmeDisparado = {};
var newsItems = [];
var currentCatIdx = 0;
var currentNewsIdx = 0;
var newsCarouselInterval = null;
var dataCache = {};
var lastRenderedMinute = '';
var timelineNodes = [];
var tabButtons = [];
var dotButtons = [];

// ── Security & Utils ──────────────────────────────────────────────────────────
function sanitizeColor(color, fallback) {
  if (typeof color === 'string' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color.trim())) {
    return color.trim();
  }
  return fallback || '#E30613';
}

function sanitizeUrl(url) {
  if (typeof url !== 'string') return '';
  var trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed) || trimmed.charAt(0) === '/') {
    return trimmed;
  }
  return '';
}

function convertDriveUrl(url) {
  if (!url) return '';
  url = url.trim();
  if (url.indexOf('drive.google.com') !== -1 || url.indexOf('googleusercontent.com') !== -1) {
    var match = url.match(/\/d\/([a-zA-Z0-9_-]+)/) || url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (match && match[1]) {
      return 'https://lh3.googleusercontent.com/d/' + match[1];
    }
  }
  return url;
}

function formatMediaUrl(url) {
  return sanitizeUrl(convertDriveUrl(url));
}

function renderMultilineText(container, text, highlightPrefix) {
  container.textContent = '';
  if (highlightPrefix) {
    var span = document.createElement('span');
    span.className = 'cardapio-periodo-label';
    span.textContent = highlightPrefix;
    container.appendChild(span);
    container.appendChild(document.createElement('br'));
    container.appendChild(document.createElement('br'));
  }

  var safeText = (text || '').replace(/<[^>]+>/g, '');
  var parts = safeText.split('|');
  for (var i = 0; i < parts.length; i++) {
    if (i > 0) {
      container.appendChild(document.createElement('br'));
      container.appendChild(document.createElement('br'));
    }
    container.appendChild(document.createTextNode(parts[i].trim()));
  }
}

function ajaxGet(url, onSuccess, onError, isJson) {
  var xhr = new XMLHttpRequest();
  xhr.open('GET', url, true);
  xhr.onreadystatechange = function () {
    if (xhr.readyState === 4) {
      if (xhr.status >= 200 && xhr.status < 300) {
        if (isJson) {
          try {
            var data = JSON.parse(xhr.responseText);
            onSuccess(data);
          } catch (e) {
            if (onError) onError(e);
          }
        } else {
          onSuccess(xhr.responseText);
        }
      } else {
        if (onError) onError(new Error('HTTP ' + xhr.status));
      }
    }
  };
  xhr.send();
}

function tempoRelativo(dateStr) {
  if (!dateStr) return '';
  var diff = Math.floor((Date.now() - new Date(dateStr).getTime()) / 60000);
  if (isNaN(diff)) return '';
  if (diff < 1) return 'agora';
  if (diff < 60) return diff + 'min';
  if (diff < 1440) return Math.floor(diff / 60) + 'h';
  return Math.floor(diff / 1440) + 'd';
}

// ── Clock & Time ──────────────────────────────────────────────────────────────
function syncTime(cb) {
  ajaxGet(API_BASE + '/api/hora-brasilia', function (data) {
    var serverMs = data.unixtime ? (data.unixtime * 1000) : new Date(data.datetime).getTime();
    serverTimeOffset = serverMs - Date.now();
    if (isNaN(serverTimeOffset)) serverTimeOffset = 0;
    if (cb) cb();
  }, function (err) {
    console.warn('[Hora Brasília] usando hora local:', err ? err.message : '');
    if (cb) cb();
  }, true);
}

function getHoraAtual() {
  var utcNow = Date.now() + serverTimeOffset;
  // Força fuso fixo de Brasília (UTC-3 = 180 min atrás do UTC),
  // compensando automaticamente TVs que aplicam horário de verão antigo (UTC-2 = 120 min).
  var brasiliaOffsetMin = 180;
  var d = new Date(utcNow);
  var tvOffsetMin = d.getTimezoneOffset();
  var adjusted = new Date(utcNow + (tvOffsetMin - brasiliaOffsetMin) * 60000);
  var finalOffsetMin = adjusted.getTimezoneOffset();
  if (finalOffsetMin !== tvOffsetMin) {
    adjusted = new Date(utcNow + (finalOffsetMin - brasiliaOffsetMin) * 60000);
  }
  return adjusted;
}

function updateClockAndAlarms() {
  var agora = getHoraAtual();

  var hh = String(agora.getHours());
  if (hh.length < 2) hh = '0' + hh;
  var mm = String(agora.getMinutes());
  if (mm.length < 2) mm = '0' + mm;

  var chave = hh + ':' + mm;
  var ss = agora.getSeconds();

  // Atualiza DOM do relógio e da timeline apenas quando o minuto muda
  if (chave !== lastRenderedMinute) {
    lastRenderedMinute = chave;
    document.getElementById('clock-time').textContent = chave;

    var dias = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
    var meses = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
    var dateStr = dias[agora.getDay()] + ', ' + agora.getDate() + ' de ' + meses[agora.getMonth()] + ' de ' + agora.getFullYear();
    document.getElementById('clock-date').textContent = dateStr;

    renderHorarios(agora);
  }

  // Janela de 5s para evitar perder o alarme caso setInterval atrase na TV
  if (ss <= 5) {
    for (var i = 0; i < HORARIOS.length; i++) {
      var h = HORARIOS[i];
      if (h.hora === chave && !alarmeDisparado[chave]) {
        alarmeDisparado[chave] = true;
        dispararAlerta(h.tipo, h.nome);
        (function (alarmKey) {
          setTimeout(function () { delete alarmeDisparado[alarmKey]; }, 90000);
        })(chave);
      }
    }
  }
}

function dispararAlerta(tipo, nome) {
  var alertaDiv = document.getElementById('alerta-sonoro');
  alertaDiv.textContent = '🚨 ' + nome;
  alertaDiv.className = 'aviso-audio show';

  var getSrc = AUDIO_MAP[tipo];
  var src = getSrc ? getSrc(nome) : 'alarme1.mp3';

  var audio = document.getElementById('audio-player');
  audio.src = src;
  var playPromise = audio.play();
  if (playPromise && playPromise.catch) {
    playPromise.catch(function (err) { console.warn('[Alarme] autoplay bloqueado:', err.message); });
  }

  setTimeout(function () {
    alertaDiv.className = 'aviso-audio';
    audio.pause();
  }, 10000);
}

// ── Horarios ──────────────────────────────────────────────────────────────────
function initTimelineDOM() {
  var timeline = document.getElementById('timeline-container');
  timeline.textContent = '';
  timelineNodes = [];

  for (var j = 0; j < HORARIOS.length; j++) {
    var h = HORARIOS[j];
    var isLast = j === HORARIOS.length - 1;

    var div = document.createElement('div');
    div.className = 'timeline-item';

    var lineWrap = document.createElement('div');
    lineWrap.className = 'timeline-line-wrap';

    var dot = document.createElement('div');
    dot.className = 'timeline-dot';
    lineWrap.appendChild(dot);

    if (!isLast) {
      var connector = document.createElement('div');
      connector.className = 'timeline-connector';
      lineWrap.appendChild(connector);
    }

    var info = document.createElement('div');
    info.className = 'timeline-info';

    var horaEl = document.createElement('div');
    horaEl.className = 'timeline-hora';
    horaEl.textContent = h.hora;

    var nomeEl = document.createElement('div');
    nomeEl.className = 'timeline-nome';
    nomeEl.textContent = h.nome;

    info.appendChild(horaEl);
    info.appendChild(nomeEl);

    var checkEl = document.createElement('span');
    checkEl.className = 'timeline-check';
    checkEl.textContent = '✓';
    checkEl.style.display = 'none';

    div.appendChild(lineWrap);
    div.appendChild(info);
    div.appendChild(checkEl);

    timeline.appendChild(div);
    timelineNodes.push({ root: div, check: checkEl });
  }
}

function renderHorarios(agoraParam) {
  if (timelineNodes.length === 0) {
    initTimelineDOM();
  }

  var agora = agoraParam || getHoraAtual();
  var agoraMin = agora.getHours() * 60 + agora.getMinutes();

  var toMin = function (hStr) {
    var parts = hStr.split(':');
    return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
  };

  var proximo = HORARIOS[0];
  for (var i = 0; i < HORARIOS.length; i++) {
    if (toMin(HORARIOS[i].hora) > agoraMin) {
      proximo = HORARIOS[i];
      break;
    }
  }

  document.getElementById('proximo-icone').textContent = ICONES[proximo.tipo] || '⏰';
  document.getElementById('proximo-hora').textContent = proximo.hora;
  document.getElementById('proximo-nome').textContent = proximo.nome;

  for (var j = 0; j < HORARIOS.length; j++) {
    var h = HORARIOS[j];
    var m = toMin(h.hora);
    var status = '';
    if (m < agoraMin) status = 'passou';
    else if (h === proximo) status = 'proximo';

    var node = timelineNodes[j];
    node.root.className = status ? ('timeline-item ' + status) : 'timeline-item';
    node.check.style.display = status === 'passou' ? '' : 'none';
  }
}

// ── Noticias ──────────────────────────────────────────────────────────────────
function initTabs() {
  if (tabButtons.length === 0) {
    var tabsContainer = document.getElementById('feed-tabs');
    tabsContainer.textContent = '';
    for (var i = 0; i < CATEGORIAS.length; i++) {
      (function (idx) {
        var c = CATEGORIAS[idx];
        var btn = document.createElement('button');
        btn.className = 'feed-tab';
        btn.textContent = c.label;
        btn.onclick = function () { loadCategory(idx); };
        tabsContainer.appendChild(btn);
        tabButtons.push(btn);
      })(i);
    }
  }

  for (var j = 0; j < tabButtons.length; j++) {
    tabButtons[j].className = 'feed-tab' + (j === currentCatIdx ? ' ativo' : '');
  }
}

function getYouTubeEmbedUrl(url) {
  if (!url) return '';
  var match = url.match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/);
  var id = (match && match[1]) ? match[1] : null;
  if (id) {
    return 'https://www.youtube.com/embed/' + id + '?autoplay=1&mute=1&controls=0&loop=1&playlist=' + id + '&enablejsapi=1';
  }
  return '';
}

function scheduleNextSlide() {
  if (newsCarouselInterval) clearTimeout(newsCarouselInterval);
  if (newsItems.length === 0) return;

  var currentItem = newsItems[currentNewsIdx];
  var delay = 8000;
  if (currentItem && currentItem.duracao && currentItem.duracao > 0) {
    delay = currentItem.duracao * 1000;
  }

  newsCarouselInterval = setTimeout(function () {
    currentNewsIdx++;
    if (currentNewsIdx >= newsItems.length) {
      var nextCat = currentCatIdx === 0 ? (window.nextNewsRef || 1) : 0;
      if (currentCatIdx !== 0) {
        window.nextNewsRef = (currentCatIdx + 1 >= CATEGORIAS.length) ? 1 : currentCatIdx + 1;
      }
      loadCategory(nextCat);
    } else {
      renderNewsContent();
    }
  }, delay);
}

function buildCategoryLists() {
  var dotsContainer = document.getElementById('destaque-dots');
  dotsContainer.textContent = '';
  dotButtons = [];

  for (var k = 0; k < newsItems.length; k++) {
    (function (dotIdx) {
      var dot = document.createElement('button');
      dot.className = 'destaque-dot';
      dot.onclick = function () {
        currentNewsIdx = dotIdx;
        renderNewsContent();
      };
      dotsContainer.appendChild(dot);
      dotButtons.push(dot);
    })(k);
  }
}

function updateActiveIndicators() {
  for (var k = 0; k < dotButtons.length; k++) {
    dotButtons[k].className = 'destaque-dot' + (k === currentNewsIdx ? ' ativo' : '');
  }
}

function handleNewsSuccess(items) {
  var loading = document.getElementById('noticias-loading');
  var errorDiv = document.getElementById('noticias-erro');
  var corpo = document.getElementById('noticias-corpo');

  newsItems = items;

  if (newsItems.length > 0) {
    corpo.style.display = 'flex';
    buildCategoryLists();
    renderNewsContent();
  } else {
    errorDiv.style.display = 'flex';
    document.getElementById('noticias-erro-msg').textContent = 'Nenhuma notícia/aviso encontrado.';
  }
  loading.style.display = 'none';
}

function handleNewsError(e) {
  var loading = document.getElementById('noticias-loading');
  var errorDiv = document.getElementById('noticias-erro');
  console.error(e);
  errorDiv.style.display = 'flex';
  document.getElementById('noticias-erro-msg').textContent = 'Erro ao buscar dados: ' + (e ? (e.message || e) : '');
  loading.style.display = 'none';
}

function loadCategory(idx) {
  currentCatIdx = idx;
  currentNewsIdx = 0;
  initTabs();

  var loading = document.getElementById('noticias-loading');
  var errorDiv = document.getElementById('noticias-erro');
  var corpo = document.getElementById('noticias-corpo');

  if (newsCarouselInterval) clearTimeout(newsCarouselInterval);

  var cat = CATEGORIAS[idx];

  // Usa cache local para feeds RSS dentro do TTL de 5 minutos
  if (!cat.isAvisos && dataCache[cat.url] && (Date.now() - dataCache[cat.url].ts < FRONTEND_RSS_CACHE_TTL_MS)) {
    errorDiv.style.display = 'none';
    loading.style.display = 'none';
    handleNewsSuccess(dataCache[cat.url].items);
    return;
  }

  loading.style.display = 'flex';
  errorDiv.style.display = 'none';
  corpo.style.display = 'none';

  if (cat.isAvisos) {
    ajaxGet(API_BASE + '/api/get-avisos?t=' + Date.now(), function (data) {
      try {
        if (data.articles && data.articles.length > 0) {
          var agora = getHoraAtual();
          var diasSemana = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
          var hojeStr = diasSemana[agora.getDay()];

          var avisosFiltrados = [];
          for (var i = 0; i < data.articles.length; i++) {
            var a = data.articles[i];
            if (a.tipo === 'cardapio') {
              var titulo = a.titulo || '';
              if (titulo.toLowerCase().indexOf(hojeStr.toLowerCase()) !== -1) {
                avisosFiltrados.push(a);
              }
            } else {
              avisosFiltrados.push(a);
            }
          }

          var items = [];
          for (var j = 0; j < avisosFiltrados.length; j++) {
            var av = avisosFiltrados[j];
            var imgUrl = formatMediaUrl(av.imagem_url || av.thumbnail || '');
            var vidUrl = formatMediaUrl(av.video_url || '');
            var tipoMidia = av.tipo_midia || '';

            if (!tipoMidia || tipoMidia === 'nenhum') {
              if (vidUrl) {
                if (vidUrl.indexOf('youtube.com') !== -1 || vidUrl.indexOf('youtu.be') !== -1) {
                  tipoMidia = 'youtube';
                } else {
                  tipoMidia = 'video';
                }
              } else if (imgUrl) {
                if (imgUrl.indexOf('youtube.com') !== -1 || imgUrl.indexOf('youtu.be') !== -1) {
                  tipoMidia = 'youtube';
                  vidUrl = imgUrl;
                } else if (imgUrl.match(/\.(mp4|webm|ogv)$/i)) {
                  tipoMidia = 'video';
                  vidUrl = imgUrl;
                } else {
                  tipoMidia = 'imagem';
                }
              } else {
                tipoMidia = 'nenhum';
              }
            } else if (tipoMidia === 'imagem') {
              if (imgUrl && (imgUrl.indexOf('youtube.com') !== -1 || imgUrl.indexOf('youtu.be') !== -1)) {
                tipoMidia = 'youtube';
                vidUrl = imgUrl;
              }
            } else if (tipoMidia === 'video') {
              if (vidUrl && (vidUrl.indexOf('youtube.com') !== -1 || vidUrl.indexOf('youtu.be') !== -1)) {
                tipoMidia = 'youtube';
              }
            }

            items.push({
              isAviso: true,
              title: av.titulo || 'Aviso',
              source: (av.tipo || 'Escola').toUpperCase(),
              url: '#',
              pubDate: av.updated_at || av.created_at || new Date().toISOString(),
              thumbnail: imgUrl,
              imagemUrl: imgUrl,
              videoUrl: vidUrl,
              tipoMidia: tipoMidia,
              duracao: av.duracao ? parseInt(av.duracao, 10) : 10,
              cor: sanitizeColor(av.cor, '#E30613'),
              icone: av.icone || '📢',
              originalDesc: av.mensagem || '',
              description: av.mensagem || ''
            });
          }
          handleNewsSuccess(items);
        } else {
          handleNewsSuccess([]);
        }
      } catch (e) { handleNewsError(e); }
    }, handleNewsError, true);
  } else {
    ajaxGet(API_BASE + '/api/rss?url=' + encodeURIComponent(cat.url), function (text) {
      try {
        var doc = new DOMParser().parseFromString(text, 'text/xml');
        var nodes = doc.querySelectorAll('item');
        var items = [];
        var maxItems = nodes.length > 15 ? 15 : nodes.length;
        for (var i = 0; i < maxItems; i++) {
          var item = nodes[i];
          var thumb = '';
          var mediaContent = item.getElementsByTagName('media:content')[0];
          if (mediaContent) {
            thumb = mediaContent.getAttribute('url') || '';
          } else {
            var descNode = item.querySelector('description');
            var desc = (descNode && descNode.textContent) ? descNode.textContent : '';
            var match = desc.match(/<img[^>]+src="([^">]+)"/);
            if (match) thumb = match[1];
          }

          var safeThumb = sanitizeUrl(thumb);
          var titleNode = item.querySelector('title');
          var linkNode = item.querySelector('link');
          var pubDateNode = item.querySelector('pubDate');
          var dNode = item.querySelector('description');

          var descText = '';
          if (dNode && dNode.textContent) {
            descText = dNode.textContent.replace(/<[^>]+>/g, '').trim().substring(0, 180);
          }

          items.push({
            title: (titleNode && titleNode.textContent) ? titleNode.textContent.trim() : 'Sem título',
            source: cat.label,
            url: (linkNode && linkNode.textContent) ? sanitizeUrl(linkNode.textContent) || '#' : '#',
            pubDate: (pubDateNode && pubDateNode.textContent) ? pubDateNode.textContent : '',
            thumbnail: safeThumb ? API_BASE + '/api/image-proxy?url=' + encodeURIComponent(safeThumb) : '',
            originalDesc: descText,
            description: descText
          });
        }
        dataCache[cat.url] = { items: items, ts: Date.now() };
        handleNewsSuccess(items);
      } catch (e) { handleNewsError(e); }
    }, handleNewsError, false);
  }
}

function renderNewsContent() {
  if (newsItems.length === 0) return;
  var item = newsItems[currentNewsIdx];

  var cardDestaque = document.getElementById('card-destaque');
  var iconeWrap = document.getElementById('destaque-aviso-icone-wrap');
  var badgeEl = document.getElementById('destaque-badge');
  var tempoEl = document.getElementById('destaque-tempo');

  // Renderizar Mídia (Imagem, Vídeo, YouTube)
  var mediaContainer = document.getElementById('destaque-media-container');
  if (mediaContainer) {
    var oldVideos = mediaContainer.getElementsByTagName('video');
    for (var v = 0; v < oldVideos.length; v++) {
      try {
        oldVideos[v].pause();
        oldVideos[v].removeAttribute('src');
        oldVideos[v].load();
      } catch (e) { }
    }
    var oldIframes = mediaContainer.getElementsByTagName('iframe');
    for (var f = 0; f < oldIframes.length; f++) {
      try {
        oldIframes[f].src = 'about:blank';
      } catch (e) { }
    }
    mediaContainer.textContent = '';
    var hasMedia = false;

    if (item.tipoMidia === 'imagem' && item.imagemUrl) {
      hasMedia = true;
      var imgEl = document.createElement('img');
      imgEl.src = item.imagemUrl;
      imgEl.className = 'destaque-banner-img';
      imgEl.onerror = function () {
        if (this.src.indexOf('lh3.googleusercontent.com/d/') !== -1) {
          var parts = this.src.split('/d/');
          if (parts[1]) {
            this.onerror = function () {
              cardDestaque.classList.remove('has-media');
              this.style.display = 'none';
            };
            this.src = 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(parts[1]) + '&sz=w1920';
            return;
          }
        }
        cardDestaque.classList.remove('has-media');
        this.style.display = 'none';
      };
      mediaContainer.appendChild(imgEl);
    } else if (item.tipoMidia === 'video' && item.videoUrl) {
      hasMedia = true;
      var videoEl = document.createElement('video');
      videoEl.src = item.videoUrl;
      videoEl.className = 'destaque-banner-video';
      videoEl.autoplay = true;
      videoEl.muted = true;
      videoEl.loop = true;
      videoEl.playsInline = true;
      videoEl.onerror = function () {
        cardDestaque.classList.remove('has-media');
        this.style.display = 'none';
      };
      mediaContainer.appendChild(videoEl);
    } else if (item.tipoMidia === 'youtube' && item.videoUrl) {
      var ytEmbed = getYouTubeEmbedUrl(item.videoUrl);
      if (ytEmbed) {
        hasMedia = true;
        var iframeEl = document.createElement('iframe');
        iframeEl.src = ytEmbed;
        iframeEl.className = 'destaque-banner-iframe';
        iframeEl.allow = 'autoplay; encrypted-media';
        mediaContainer.appendChild(iframeEl);
      }
    } else if (!item.isAviso && item.thumbnail) {
      hasMedia = true;
      var imgNoticia = document.createElement('img');
      imgNoticia.src = item.thumbnail;
      imgNoticia.className = 'destaque-banner-img';
      imgNoticia.onerror = function () {
        cardDestaque.classList.remove('has-media');
        this.style.display = 'none';
      };
      mediaContainer.appendChild(imgNoticia);
    }

    if (hasMedia) {
      cardDestaque.classList.add('has-media');
    } else {
      cardDestaque.classList.remove('has-media');
    }
  }

  var displayText = item.originalDesc || item.description || '';
  var highlightPrefix = '';

  if (item.isAviso) {
    var safeCor = sanitizeColor(item.cor, '#E30613');
    cardDestaque.className = 'card-destaque aviso-mode' + (cardDestaque.classList.contains('has-media') ? ' has-media' : '');
    cardDestaque.style.cssText = '';
    cardDestaque.style.setProperty('--aviso-cor', safeCor);
    badgeEl.style.backgroundColor = safeCor;
    tempoEl.textContent = '';

    if (item.icone) {
      iconeWrap.style.display = 'block';
      document.getElementById('destaque-aviso-icone').textContent = item.icone;
    } else {
      iconeWrap.style.display = 'none';
    }

    if (item.source === 'CARDAPIO' && displayText.indexOf('|') !== -1) {
      var partesRaw = displayText.split('|');
      var agora = getHoraAtual();
      var tempoAtual = agora.getHours() + agora.getMinutes() / 60;

      var filtroStr = 'MANHÃ:';
      if (tempoAtual > 9.25 && tempoAtual < 11.0) filtroStr = 'ALMOÇO:';
      else if (tempoAtual >= 11.0) filtroStr = 'TARDE:';

      for (var pIdx = 0; pIdx < partesRaw.length; pIdx++) {
        var trimmedPart = partesRaw[pIdx].trim();
        if (trimmedPart.toUpperCase().indexOf(filtroStr) === 0) {
          highlightPrefix = filtroStr;
          displayText = trimmedPart.substring(filtroStr.length).trim();
          break;
        }
      }
    }
  } else {
    cardDestaque.className = 'card-destaque' + (cardDestaque.classList.contains('has-media') ? ' has-media' : '');
    cardDestaque.style.cssText = '';
    badgeEl.style.backgroundColor = 'var(--accent)';
    tempoEl.textContent = tempoRelativo(item.pubDate);
    iconeWrap.style.display = 'none';
  }

  var tituloEl = document.getElementById('destaque-titulo');
  var descEl = document.getElementById('destaque-desc');

  badgeEl.textContent = item.source;

  var cleanDesc = displayText.replace(/<[^>]+>/g, '').trim();
  var hasCaptionText = cleanDesc.length > 0 && cleanDesc.toLowerCase() !== (item.title || '').toLowerCase();
  var isMediaActive = cardDestaque.classList.contains('has-media');

  if (isMediaActive && !hasCaptionText) {
    cardDestaque.classList.remove('has-caption');
    tituloEl.style.display = 'none';
    descEl.style.display = 'none';
    tituloEl.textContent = '';
    descEl.textContent = '';
  } else {
    if (isMediaActive) {
      cardDestaque.classList.add('has-caption');
    } else {
      cardDestaque.classList.remove('has-caption');
    }
    tituloEl.style.display = 'block';
    descEl.style.display = 'block';
    tituloEl.textContent = item.title;
    renderMultilineText(descEl, displayText, highlightPrefix);
  }

  updateActiveIndicators();
  scheduleNextSlide();
}

// ── Auto Refresh ──────────────────────────────────────────────────────────────
function scheduleAutoRefresh() {
  setTimeout(function checkAndReload() {
    var alertaDiv = document.getElementById('alerta-sonoro');
    var audioEl = document.getElementById('audio-player');
    var isAudioPlaying = audioEl && !audioEl.paused && audioEl.currentTime > 0;
    var isAlertaActive = alertaDiv && alertaDiv.classList.contains('show');

    // Se houver áudio/alarme tocando no momento, adia a recarga por 30s
    if (isAudioPlaying || isAlertaActive) {
      console.log('[AutoRefresh] Alarme ou áudio em execução. Adiando recarga por 30s...');
      setTimeout(checkAndReload, 30 * 1000);
    } else {
      console.log('[AutoRefresh] Executando recarga da página para limpeza de memória RAM...');
      window.location.reload();
    }
  }, AUTO_REFRESH_INTERVAL_MS);
}

// ── Startup ───────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', function () {
  initTimelineDOM();
  syncTime(function () {
    updateClockAndAlarms();
    setInterval(updateClockAndAlarms, 1000);
    setInterval(syncTime, 30 * 60 * 1000);

    window.nextNewsRef = 1;
    loadCategory(0);

    // Agenda atualização automática de 2h
    scheduleAutoRefresh();
  });
});
