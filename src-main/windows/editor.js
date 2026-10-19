const fsPromises = require('fs/promises');
const path = require('path');
const nodeURL = require('url');
const zlib = require('zlib');
const nodeCrypto = require('crypto');
const { app, dialog, nativeTheme } = require('electron');
const ProjectRunningWindow = require('./project-running-window');
const AddonsWindow = require('./addons');
const DesktopSettingsWindow = require('./desktop-settings');
const PrivacyWindow = require('./privacy');
const AboutWindow = require('./about');
const PackagerWindow = require('./packager');
const { createAtomicWriteStream } = require('../atomic-write-stream');
const { translate, updateLocale, getStrings } = require('../l10n');
const { APP_NAME } = require('../brand');
const prompts = require('../prompts');
const settings = require('../settings');
const privilegedFetch = require('../fetch');
const RichPresence = require('../rich-presence.js');
const FileAccessWindow = require('./file-access-window.js');
const ExtensionDocumentationWindow = require('./extension-documentation.js');
const ExtensionEditorWindow = require('./extension-editor.js');
const blur = require('./blur');

const TYPE_FILE = 'file';
const TYPE_URL = 'url';
const TYPE_SCRATCH = 'scratch';
const TYPE_SAMPLE = 'sample';
const TYPE_SAMPLE_ASTRA = 'sample-astra';
const TURBOWARP_EXTENSIONS_ORIGIN = 'https://extensions.turbowarp.org';
const ASTRA_EXTENSIONS_ORIGIN = 'https://editors.astras.top';
const ASTRA_EXTENSIONS_PREFIX = '/extensions';

/**
 * Convert supported online extension-library URLs to local protocol redirects.
 * @param {string} input
 * @returns {{protocol: 'tw-extensions'|'tw-astra-extensions', path: string}|null}
 */
const getCachedExtensionsRedirect = (input) => {
  let parsed;
  try {
    parsed = new URL(input);
  } catch (e) {
    return null;
  }

  if (parsed.origin === TURBOWARP_EXTENSIONS_ORIGIN) {
    return {
      protocol: 'tw-extensions',
      path: parsed.pathname
    };
  }

  if (
    parsed.origin === ASTRA_EXTENSIONS_ORIGIN &&
    (
      parsed.pathname === ASTRA_EXTENSIONS_PREFIX ||
      parsed.pathname.startsWith(`${ASTRA_EXTENSIONS_PREFIX}/`)
    )
  ) {
    const stripped = parsed.pathname.slice(ASTRA_EXTENSIONS_PREFIX.length);
    const normalized = (stripped || '/').replace(/\/{2,}/g, '/');
    return {
      protocol: 'tw-astra-extensions',
      path: normalized
    };
  }

  return null;
};

class OpenedFile {
  constructor(type, path) {
    /** @type {TYPE_FILE|TYPE_URL|TYPE_SCRATCH|TYPE_SAMPLE|TYPE_SAMPLE_ASTRA} */
    this.type = type;

    /**
     * Absolute file path or URL
     * @type {string}
     */
    this.path = path;
  }

  async read() {
    if (this.type === TYPE_FILE) {
      return {
        name: path.basename(this.path),
        data: await fsPromises.readFile(this.path)
      };
    }

    if (this.type === TYPE_URL) {
      const buffer = await privilegedFetch(this.path);
      return {
        name: decodeURIComponent(path.basename(this.path)),
        data: buffer
      };
    }

    if (this.type === TYPE_SCRATCH) {
      const metadata = await privilegedFetch.json(`https://api.scratch.mit.edu/projects/${this.path}`);
      const token = metadata.project_token;
      const title = metadata.title;

      const projectBuffer = await privilegedFetch(`https://projects.scratch.mit.edu/${this.path}?token=${token}`);
      return {
        name: title,
        data: projectBuffer
      };
    }

    if (this.type === TYPE_SAMPLE || this.type === TYPE_SAMPLE_ASTRA) {
      const isAstraSample = this.type === TYPE_SAMPLE_ASTRA;
      const sampleRoot = path.resolve(
        __dirname,
        isAstraSample ? '../../dist-astra-extensions/samples/' : '../../dist-extensions/samples/'
      );
      const resolvedPath = path.join(sampleRoot, this.path);
      if (resolvedPath.startsWith(sampleRoot)) {
        let data;
        if (isAstraSample) {
          data = await fsPromises.readFile(resolvedPath);
        } else {
          const compressedPath = `${resolvedPath}.br`;
          const compressedData = await fsPromises.readFile(compressedPath);

          // dist-extensions is all brotli'd; must decompress
          data = await new Promise((resolve, reject) => {
            zlib.brotliDecompress(compressedData, (err, res) => {
              if (err) {
                reject(err);
              } else {
                resolve(res);
              }
            });
          });
        }

        return {
          name: this.path,
          data
        };
      }
      throw new Error('Unsafe join');
    }

    throw new Error(`Unknown type: ${this.type}`);
  }
}

/**
 * @param {string} file
 * @param {string|null} workingDirectory
 * @returns {OpenedFile}
 */
const parseOpenedFile = (file, workingDirectory) => {
  let url;
  try {
    url = new URL(file);
  } catch (e) {
    // Error means it was not a valid full URL
  }

  if (url) {
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      // Scratch URLs require special treatment as they are not direct downloads.
      const scratchMatch = file.match(/^https?:\/\/scratch\.mit\.edu\/projects\/(\d+)\/?/);
      if (scratchMatch) {
        return new OpenedFile(TYPE_SCRATCH, scratchMatch[1]);
      }

      // Need to manually redirect extension samples to the copies we already have offline as the
      // fetching code will not go through web request handlers or custom protocols.
      const cachedExtensionsRedirect = getCachedExtensionsRedirect(file);
      if (cachedExtensionsRedirect) {
        const sampleMatch = cachedExtensionsRedirect.path.match(/^\/samples\/(.+\.sb3)$/);
        if (sampleMatch) {
          return new OpenedFile(
            cachedExtensionsRedirect.protocol === 'tw-astra-extensions' ? TYPE_SAMPLE_ASTRA : TYPE_SAMPLE,
            decodeURIComponent(sampleMatch[1])
          );
        }
      }

      return new OpenedFile(TYPE_URL, file);
    }

    // Parse file:// URLs.
    // Notably we receive these in the flatpak version of the app when we can only access a file through
    // the XDG document portal instead of having direct access with eg. --filesystem=home
    if (url.protocol === 'file:') {
      let filePath;
      try {
        filePath = nodeURL.fileURLToPath(file);
      } catch (e) {
        // Very unlikely but possible
      }

      if (filePath) {
        return new OpenedFile(TYPE_FILE, path.resolve(workingDirectory, filePath));
      }
    }

    // Don't throw an error just because we don't recognize the URL protocol as
    // Windows paths look close enough to real URLs to be parsed successfully.
  }

  return new OpenedFile(TYPE_FILE, path.resolve(workingDirectory, file));
};

/**
 * @returns {Array<{path: string; app: string;}>}
 */
const getUnsafePaths = () => {
  if (process.platform !== 'win32') {
    // This problem doesn't really exist on other platforms
    return [];
  }

  const localPrograms = path.join(app.getPath('home'), 'AppData', 'Local', 'Programs');
  const appData = app.getPath('appData');
  return [
    // Current app, regardless of where it is installed or how modded it is
    {
      path: path.dirname(app.getPath('exe')),
      app: APP_NAME,
    },
    {
      path: app.getPath('userData'),
      app: APP_NAME,
    },

    // TurboWarp Desktop defaults
    {
      path: path.join(appData, 'astraeditor-desktop'),
      app: 'AstraEditor Desktop'
    },
    {
      path: path.join(localPrograms, 'AstraEditor'),
      app: 'AstraEditor Desktop'
    },

    // Scratch Desktop defaults
    {
      path: path.join(appData, 'Scratch'),
      app: 'Scratch Desktop'
    },
    {
      path: path.join(localPrograms, 'Scratch 3'),
      app: 'Scratch Desktop'
    }
  ];
};

/**
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
const isChildPath = (parent, child) => {
  const relative = path.relative(parent, child);
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/**
 * @returns {string} A unique string.
 */
const generateFileId = () => {
  // Note that we can't use the randomUUID from web crypto as we need to support Electron 22.
  return `desktop_file_id{${nodeCrypto.randomUUID()}}`;
};

class EditorWindow extends ProjectRunningWindow {
  /**
   * @param {OpenedFile|null} initialFile
   * @param {boolean} isInitiallyFullscreen
   */
  constructor(initialFile, isInitiallyFullscreen) {
    super();

    /**
     * Ideally we would revoke access after loading a new project, but our file handle handling in
     * the GUI isn't robust enough for that yet. We do at least use random file handle IDs which
     * makes it much harder for malicious code in the renderer process to enumerate all previously
     * opened IDs and overwrite them.
     * @type {Map<string, OpenedFile>}
     */
    this.openedFiles = new Map();
    this.activeFileId = null;

    if (initialFile !== null) {
      this.activeFileId = generateFileId();
      this.openedFiles.set(this.activeFileId, initialFile);
    }

    this.openedProjectAt = Date.now();

    /**
     * @param {string} id
     * @returns {OpenedFile}
     * @throws if invalid ID
     */
    const getFileById = (id) => {
      if (!this.openedFiles.has(id)) {
        throw new Error('Invalid file ID');
      }
      return this.openedFiles.get(id);
    };

    let processingWillPreventUnload = false;
    this.window.webContents.on('will-prevent-unload', () => {
      // Using showMessageBoxSync synchronously in the event handler causes broken focus on Windows.
      // See https://github.com/TurboWarp/desktop/issues/1245
      // To work around that, we won't cancel that will-prevent-unload event so the window stays
      // open. After a very short delay to let focus get fixed, we'll show a dialog and force close
      // the window ourselves if the user wants.

      // Due to the timeout, this event could theoretically fire multiple times before we show the
      // dialog. Make sure to only show one dialog if that happens.
      if (processingWillPreventUnload) {
        return;
      }
      processingWillPreventUnload = true;

      setTimeout(() => {
        const choice = dialog.showMessageBoxSync(this.window, {
          title: APP_NAME,
          type: 'info',
          buttons: [
            translate('unload.stay'),
            translate('unload.leave')
          ],
          cancelId: 0,
          defaultId: 0,
          message: translate('unload.message'),
          detail: translate('unload.detail'),
          noLink: true
        });
        if (choice === 1) {
          this.window.webContents.executeJavaScript('window.__ae_reload_via_addons')
            .then(isAddonsReload => {
              if (isAddonsReload) {
                this.window.webContents.executeJavaScript(`
                  window.onbeforeunload = null;
                  window.__ae_reload_via_addons = false;
                  location.reload();
                `);
              } else {
                this.window.destroy();
              }
            })
            .catch(() => {
              this.window.destroy();
            });
        }
        processingWillPreventUnload = false;
      });
    });

    this.window.on('page-title-updated', (event, title, explicitSet) => {
      event.preventDefault();
      if (explicitSet && title) {
        this.window.setTitle(`${title} - ${APP_NAME}`);
        this.projectTitle = title;
      } else {
        this.window.setTitle(APP_NAME);
        this.projectTitle = '';
      }

      this.updateRichPresence();
    });
    this.window.setTitle(APP_NAME);

    this.window.on('focus', () => {
      this.updateRichPresence();
    });

    this.ipc.on('is-initially-fullscreen', (e) => {
      e.returnValue = isInitiallyFullscreen;
    });

    this.ipc.handle('get-initial-file', () => {
      return this.activeFileId;
    });

    this.ipc.handle('get-file', async (event, id) => {
      const file = getFileById(id);
      const { name, data } = await file.read();
      return {
        name,
        type: file.type,
        data
      };
    });

    this.ipc.on('set-locale', async (event, locale) => {
      if (settings.locale !== locale) {
        settings.locale = locale;
        updateLocale(locale);

        // Imported late due to circular dependency
        const rebuildMenuBar = require('../menu-bar');
        rebuildMenuBar();

        // Let the save happen in the background, not important
        Promise.resolve().then(() => settings.save());
      }
      event.returnValue = {
        strings: getStrings()
      };
    });

    this.ipc.handle('set-changed', (event, changed) => {
      this.window.setDocumentEdited(changed);
    });

    this.ipc.handle('opened-file', (event, id) => {
      const file = getFileById(id);
      if (file.type !== TYPE_FILE) {
        throw new Error('Not a file');
      }
      this.activeFileId = id;
      this.openedProjectAt = Date.now();
      this.window.setRepresentedFilename(file.path);
    });

    this.ipc.handle('closed-file', () => {
      this.activeFileId = null;
      this.window.setRepresentedFilename('');
    });

    this.ipc.handle('show-open-file-picker', async () => {
      const result = await dialog.showOpenDialog(this.window, {
        properties: ['openFile'],
        defaultPath: settings.lastDirectory,
        filters: [
          {
            name: 'Scratch Project',
            extensions: ['sb3', 'sb2', 'sb'],
          }
        ]
      });
      if (result.canceled) {
        return null;
      }

      const filePath = result.filePaths[0];
      settings.lastDirectory = path.dirname(filePath);
      await settings.save();

      const id = generateFileId();
      this.openedFiles.set(id, new OpenedFile(TYPE_FILE, filePath));

      return {
        id,
        name: path.basename(filePath)
      };
    });

    this.ipc.handle('show-save-file-picker', async (event, suggestedName) => {
      const result = await dialog.showSaveDialog(this.window, {
        defaultPath: path.join(settings.lastDirectory, suggestedName),
        filters: [
          {
            name: 'Scratch 3 Project',
            extensions: ['sb3'],
          }
        ]
      });
      if (result.canceled) {
        return null;
      }

      const filePath = result.filePath;

      const unsafePath = getUnsafePaths().find(i => isChildPath(i.path, filePath));
      if (unsafePath) {
        // No need to block until the message box is closed
        dialog.showMessageBox(this.window, {
          type: 'error',
          title: APP_NAME,
          message: translate('unsafe-path.title'),
          detail: translate(`unsafe-path.details`)
            .replace('{APP_NAME}', unsafePath.app)
            .replace('{file}', filePath),
          noLink: true
        });
        return null;
      }

      settings.lastDirectory = path.dirname(filePath);
      await settings.save();

      const id = generateFileId();
      this.openedFiles.set(id, new OpenedFile(TYPE_FILE, filePath));

      return {
        id,
        name: path.basename(filePath)
      };
    });

    this.ipc.handle('get-preferred-media-devices', () => {
      return {
        microphone: settings.microphone,
        camera: settings.camera
      };
    });

    this.ipc.on('start-write-stream', async (startEvent, id) => {
      const file = getFileById(id);
      if (file.type !== TYPE_FILE) {
        throw new Error('Not a file');
      }

      const port = startEvent.ports[0];

      /** @type {NodeJS.WritableStream|null} */
      let writeStream = null;

      const handleError = (error) => {
        console.error('Write stream error', error);
        port.postMessage({
          error
        });

        // Make sure the port is started in case we encounter an error before we normally
        // begin to accept messages.
        port.start();
      };

      try {
        writeStream = await createAtomicWriteStream(file.path);
      } catch (error) {
        handleError(error);
        return;
      }

      writeStream.on('atomic-error', handleError);

      const handleMessage = (data) => {
        if (data.write) {
          if (writeStream.write(data.write)) {
            // Still more space in the buffer. Ask for more immediately.
            return;
          }
          // Wait for the buffer to become empty before asking for more.
          return new Promise(resolve => {
            writeStream.once('drain', resolve);
          });
        } else if (data.finish) {
          // Wait for the atomic file write to complete.
          return new Promise(resolve => {
            writeStream.once('atomic-finish', resolve);
            writeStream.end();
          });
        } else if (data.abort) {
          writeStream.emit('error', new Error('Aborted by renderer process'));
          return;
        }
        throw new Error('Unknown message from renderer');
      };

      port.on('message', async (messageEvent) => {
        try {
          const data = messageEvent.data;
          const id = data.id;
          const result = await handleMessage(data);
          port.postMessage({
            response: {
              id,
              result
            }
          });
        } catch (error) {
          handleError(error);
        }
      });

      port.start();
    });

    this.ipc.on('alert', (event, message) => {
      event.returnValue = prompts.alert(this.window, message);
    });

    this.ipc.on('confirm', (event, message) => {
      event.returnValue = prompts.confirm(this.window, message);
    });

    this.ipc.handle('open-packager', () => {
      PackagerWindow.forEditor(this);
    });

    this.ipc.handle('open-new-window', () => {
      EditorWindow.newWindow();
    });

    this.ipc.handle('open-addon-settings', (event, search) => {
      AddonsWindow.show(search);
    });

    this.ipc.handle('open-desktop-settings', () => {
      DesktopSettingsWindow.show();
    });

    this.ipc.handle('open-extension-editor', () => {
      ExtensionEditorWindow.forEditor(this);
    });

    this.ipc.handle('open-privacy', () => {
      PrivacyWindow.show();
    });

    this.ipc.handle('open-about', () => {
      AboutWindow.show();
    });

    this.ipc.handle('check-for-updates', async () => {
      const { manualCheckForUpdates } = require('../update-checker');
      const result = await manualCheckForUpdates();
      if (result.error) {
        dialog.showMessageBox(this.window, {
          type: 'error',
          title: APP_NAME,
          message: translate('update.check-error'),
          detail: result.error.message,
          noLink: true
        });
      } else if (!result.hasUpdate) {
        dialog.showMessageBox(this.window, {
          type: 'info',
          title: APP_NAME,
          message: translate('update.up-to-date'),
          detail: translate('update.up-to-date-detail').replace('{version}', result.currentVersion),
          noLink: true
        });
      }
    });

    this.ipc.handle('minimize-window', () => {
      this.window.minimize();
    });

    this.ipc.handle('maximize-window', () => {
      if (this.window.isMaximized()) {
        this.window.unmaximize();
      } else {
        this.window.maximize();
      }
    });

    this.ipc.handle('is-maximized', () => {
      return this.window.isMaximized();
    });

    const notifyMaximizeState = () => {
      this.window.webContents.send('maximize-state-changed', this.window.isMaximized());
    };
    const setFullScreenAttribute = (value) => {
      // Use literal values instead of isFullScreen() here: on Windows the
      // internal flag may not be updated yet when these events fire, which
      // would write the inverted state.
      this.window.webContents
        .executeJavaScript(`document.documentElement.setAttribute('isfullscreen', ${value});`)
        .catch(() => {});
    };
    this.window.on('maximize', notifyMaximizeState);
    this.window.on('unmaximize', notifyMaximizeState);
    this.window.on('enter-full-screen', () => {
      notifyMaximizeState();
      setFullScreenAttribute(true);
    });
    this.window.on('leave-full-screen', () => {
      notifyMaximizeState();
      setFullScreenAttribute(false);
    });
    // Re-sync after page (re)loads, e.g. app started directly into fullscreen
    this.window.webContents.on('did-finish-load', () => {
      setTimeout(() => {
        setFullScreenAttribute(this.window.isFullScreen());
      }, 1000);
    });

    this.ipc.handle('close-window', () => {
      this.window.close();
    });

    this.ipc.on('get-local-storage', (event, key) => {
      const result = this.window.webContents.executeJavaScript(`localStorage.getItem('${key}')`);
      event.returnValue = result;
    });

    this.ipc.handle('get-advanced-customizations', async () => {
      const USERSCRIPT_PATH = path.join(app.getPath('userData'), 'userscript.js');
      const USERSTYLE_PATH = path.join(app.getPath('userData'), 'userstyle.css');

      const [userscript, userstyle] = await Promise.all([
        fsPromises.readFile(USERSCRIPT_PATH, 'utf-8').catch(() => ''),
        fsPromises.readFile(USERSTYLE_PATH, 'utf-8').catch(() => '')
      ]);

      return {
        userscript,
        userstyle
      };
    });

    this.ipc.handle('check-drag-and-drop-path', (event, filePath) => {
      FileAccessWindow.check(filePath);
    });

    this.ipc.handle('changed-window-controls-style', (event, config) => this.updateWindowControls(config));

    /**
     * Refers to the full screen button in the editor, not the OS-level fullscreen through
     * F11/Alt+Enter (Windows, Linux) or buttons provided by the OS (macOS).
     */
    this.isInEditorFullScreen = false;

    this.ipc.handle('set-is-full-screen', (event, isFullScreen) => {
      this.isInEditorFullScreen = !!isFullScreen;
    });

    this.ipc.handle('set-window-theme', (event, theme) => {
      if (process.platform === 'win32') {
        if(!theme) theme = "{}";
        /** @type {string} */
        const themeString = JSON.parse(theme).gui ?? 'dark';
        if (themeString.indexOf('light') !== -1 || themeString.indexOf('white') !== -1) nativeTheme.themeSource = 'light';
        else if (themeString.indexOf('dark') !== -1) nativeTheme.themeSource = 'dark';
        else nativeTheme.themeSource = 'system'
      }
    });

    this.loadURL('tw-editor://./gui/gui.html');
    this.show();

    // Windows mica blur effect (theme controlled by nativeTheme.themeSource in index.js)
    if (process.platform === 'win32' && settings.useBlurBackground) {
      this.window.setBackgroundMaterial('mica');
    }
  }

  getPreload() {
    return 'editor';
  }

  getDimensions() {
    return {
      width: 1280,
      height: 800
    };
  }

  getBackgroundColor() {
    if (process.platform === 'win32') {
      return '#333333';
    }
    return '#33333300';
  }

  getWindowOptions() {
    const options = super.getWindowOptions();
    options.titleBarStyle = 'hidden';
    options.minWidth = 1024;
    options.minHeight = 640;

    // macOS vibrancy blur effect
    if (process.platform === 'darwin') {
      options.vibrancy = 'under-window';
      options.transparent = true;
    }

    // Windows use setBackgroundMaterial instead of transparent
    if (process.platform === 'win32') {
      options.transparent = false;
    } else {
      options.transparent = true;
    }

    return options;
  }

  applySettings() {
    this.window.webContents.setBackgroundThrottling(settings.backgroundThrottling);
  }

  async updateBlurBackground(useBlurBackground) {
    if (useBlurBackground) {
      this.window.setBackgroundMaterial('mica');
      await this.updateBlurAlphaGain()
    } else {
      this.window.setBackgroundMaterial('none');
      await this.clearBlurAlphaGain()
    }
  }

  updateWindowControls(config){
    // macOS uses native traffic lights, no titleBarOverlay
    if (process.platform === 'darwin') return;
    try {
      this.window.setTitleBarOverlay({
        color: config.color,
        symbolColor: config.symbolColor,
        height: config.height
      });
    } catch {}
  }

  async updateBlurAlphaGain() {
    const updateBlurCSS = blur.updateBlurCSS;
    await updateBlurCSS(this.window.webContents);
  }

  async clearBlurAlphaGain() {
    const removeBlurCSS = blur.removeBlurCSS;
    await removeBlurCSS(this.window.webContents);
  }

  enumerateMediaDevices() {
    // Used by desktop settings
    return new Promise((resolve, reject) => {
      this.ipc.once('enumerated-media-devices', (event, result) => {
        if (typeof result.error !== 'undefined') {
          reject(result.error);
        } else {
          resolve(result.devices);
        }
      });
      this.window.webContents.send('enumerate-media-devices');
    });
  }

  handleWindowOpen(details) {
    const url = new URL(details.url);
    const params = new URLSearchParams(url.search);

    // Open extension library upload page in-app
    if (
      url.protocol === 'tw-editor:' &&
      url.host === '.' &&
      url.pathname === '/gui/upload.html'
    ) {
      const UploadWindow = require('./upload');
      UploadWindow.open(this.window);
      return {
        action: 'deny'
      };
    }

    // Open extension sample projects in-app
    if (
      url.protocol === 'tw-editor:' &&
      url.host === '.' &&
      params.has('project_url')
    ) {
      const projectUrl = params.get('project_url');
      const parsedFile = parseOpenedFile(projectUrl, null);
      if (parsedFile.type === TYPE_SAMPLE || parsedFile.type === TYPE_SAMPLE_ASTRA) {
        new EditorWindow(parsedFile, null);
        return {
          action: 'deny'
        };
      }
    }

    // Open extension documentation in-app
    const cachedExtensionsRedirect = getCachedExtensionsRedirect(details.url);
    if (cachedExtensionsRedirect) {
      const docsPath = cachedExtensionsRedirect.path.replace(/^\//, '');
      if (docsPath) {
        ExtensionDocumentationWindow.open(docsPath, cachedExtensionsRedirect.protocol);
        return {
          action: 'deny'
        };
      }
    }

    return super.handleWindowOpen(details);
  }

  canExitFullscreenByPressingEscape() {
    return !this.isInEditorFullScreen;
  }

  updateRichPresence() {
    RichPresence.setActivity(this.projectTitle, this.openedProjectAt);
  }

  /**
   * @param {string[]} files
   * @param {boolean} fullscreen
   * @param {string|null} workingDirectory
   */
  static openFiles(files, fullscreen, workingDirectory) {
    if (files.length === 0) {
      EditorWindow.newWindow(fullscreen);
    } else {
      for (const file of files) {
        new EditorWindow(parseOpenedFile(file, workingDirectory), fullscreen);
      }
    }
  }

  /**
   * Open a new window with the default project.
   * @param {boolean} fullscreen
   */
  static newWindow(fullscreen) {
    new EditorWindow(null, fullscreen);
  }
}

module.exports = EditorWindow;
