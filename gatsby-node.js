'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const workboxBuild = require('workbox-build')
const { slash } = require('gatsby-core-utils')
const glob = require('glob')
const _ = require('lodash')
const getResourcesFromHTML = require('./get-resources-from-html')

exports.onPreBootstrap = function ({ cache }) {
  const appShellSourcePath = path.join(__dirname, 'app-shell.js')
  const appShellTargetPath = path.join(cache.directory, 'app-shell.js')
  fs.copyFileSync(appShellSourcePath, appShellTargetPath)
}

exports.createPages = function ({ actions, cache }) {
  const appShellPath = path.join(cache.directory, 'app-shell.js')
  if (process.env.NODE_ENV === 'production') {
    actions.createPage({
      path: '/offline-plugin-app-shell-fallback/',
      component: slash(appShellPath),
    })
  }
}

let s
function readStats() {
  if (s) return s
  s = JSON.parse(
    fs.readFileSync(process.cwd() + '/public/webpack.stats.json', 'utf-8')
  )
  return s
}

function getAssetsForChunks(chunks) {
  return _.compact(
    _.flatten(chunks.map(chunk => readStats().assetsByChunkName[chunk]))
  )
}

function getPrecachePages(globs, base) {
  const precachePages = []
  globs.forEach(page => {
    glob.sync(base + page).forEach(p => {
      const isDirectory = fs.lstatSync(p).isDirectory()
      let precachePath
      if (isDirectory && fs.existsSync(p + '/index.html')) {
        precachePath = p + '/index.html'
      } else if (p.endsWith('.html')) {
        precachePath = p
      } else {
        return
      }
      if (precachePages.indexOf(precachePath) === -1) {
        precachePages.push(precachePath)
      }
    })
  })
  return precachePages
}

/**
 * Convert a runtimeCaching config entry into a workbox.routing.registerRoute() call string.
 */
function runtimeCachingToRegisterRoute(entry) {
  if (!entry || !entry.urlPattern || !entry.handler) return null

  let patternStr
  if (entry.urlPattern instanceof RegExp) {
    patternStr = entry.urlPattern.toString()
  } else {
    patternStr = `new RegExp(${JSON.stringify(entry.urlPattern)})`
  }

  const optionsStr = entry.options ? JSON.stringify(entry.options) : ''
  return `workbox.routing.registerRoute(${patternStr}, new workbox.strategies.${entry.handler}(${optionsStr}), 'GET');`
}

exports.onPostBuild = async function (
  args,
  {
    precachePages: precachePagesGlobs = [],
    appendScript = null,
    debug = undefined,
    workboxConfig = {},
  }
) {
  const { pathPrefix, reporter } = args
  const rootDir = 'public'

  // Get exact asset filenames for app and offline app shell chunks
  // Find the app-shell chunk dynamically — the chunk name varies depending on
  // whether the package is installed as scoped (@org/name) or unscoped
  const stats = readStats()
  const appShellChunk = Object.keys(stats.assetsByChunkName).find(name =>
    name.includes('gatsby-plugin-offline-app-shell-js')
  )
  if (!appShellChunk) {
    reporter.panic(
      'gatsby-plugin-offline: could not find app-shell chunk in webpack stats. ' +
        'Available chunks: ' +
        Object.keys(stats.assetsByChunkName).join(', ')
    )
  }
  const files = getAssetsForChunks([
    'app',
    'webpack-runtime',
    appShellChunk,
  ])
  const appFile = files.find(file => file.startsWith('app-'))

  const offlineShellPath =
    process.cwd() + '/' + rootDir + '/offline-plugin-app-shell-fallback/index.html'
  const precachePages = [offlineShellPath].concat(
    getPrecachePages(precachePagesGlobs, process.cwd() + '/' + rootDir).filter(
      page => page !== offlineShellPath
    )
  )
  const criticalFilePaths = _.uniq(
    precachePages.flatMap(page => getResourcesFromHTML(page, pathPrefix))
  )
  const globPatterns = files.concat(
    ['offline-plugin-app-shell-fallback/index.html'].concat(criticalFilePaths)
  )
  const manifests = ['manifest.json', 'manifest.webmanifest']
  manifests.forEach(file => {
    if (fs.existsSync(rootDir + '/' + file)) globPatterns.push(file)
  })

  // Build the default options (same as upstream, minus importWorkboxFrom)
  const defaultRuntimeCaching = [
    process.env.CYPRESS_SUPPORT
      ? { urlPattern: /\/__cypress\//, handler: 'NetworkOnly' }
      : false,
    {
      urlPattern: /(\.js$|\.css$|static\/)/,
      handler: 'CacheFirst',
    },
    {
      urlPattern: /^https?:.*\/page-data\/.*\.json/,
      handler: 'StaleWhileRevalidate',
    },
    {
      urlPattern:
        /^https?:.*\.(png|jpg|jpeg|webp|avif|svg|gif|tiff|js|woff|woff2|json|css)$/,
      handler: 'StaleWhileRevalidate',
    },
    {
      urlPattern: /^https?:\/\/fonts\.googleapis\.com\/css/,
      handler: 'StaleWhileRevalidate',
    },
  ].filter(Boolean)

  const options = {
    globDirectory: rootDir,
    globPatterns: globPatterns,
    modifyURLPrefix: {
      '/': pathPrefix + '/',
    },
    cacheId: 'gatsby-plugin-offline',
    dontCacheBustURLsMatching: /(\.js$|\.css$|static\/)/,
    runtimeCaching: defaultRuntimeCaching,
  }

  const combinedOptions = _.merge(options, workboxConfig)

  // Copy idb-keyval IIFE to public/
  const idbKeyvalFile = 'idb-keyval-iife.min.js'
  const idbKeyvalSource = require.resolve('idb-keyval/dist/' + idbKeyvalFile)
  const idbKeyvalPackageJson = require('idb-keyval/package.json')
  const idbKeyValVersioned =
    'idb-keyval-' + idbKeyvalPackageJson.version + '-iife.min.js'
  const idbKeyvalDest = 'public/' + idbKeyValVersioned
  fs.createReadStream(idbKeyvalSource).pipe(fs.createWriteStream(idbKeyvalDest))

  // Copy Workbox v7 libraries to public/
  const workboxDir = await workboxBuild.copyWorkboxLibraries(rootDir)

  // Generate runtime caching registerRoute() calls
  const runtimeCachingLines = combinedOptions.runtimeCaching
    .map(runtimeCachingToRegisterRoute)
    .filter(Boolean)
    .join('\n')

  // Build debug config string
  const debugConfig =
    debug !== undefined ? ', debug: ' + JSON.stringify(debug) : ''

  // Read sw-template.js and replace placeholders
  let swTemplate = fs.readFileSync(
    path.join(__dirname, 'sw-template.txt'),
    'utf8'
  )
  swTemplate = swTemplate
    .replace(/%workboxDir%/g, workboxDir)
    .replace(/%cacheId%/g, combinedOptions.cacheId)
    .replace(/%pathPrefix%/g, pathPrefix)
    .replace(/%appFile%/g, appFile)
    .replace(/%idbKeyValVersioned%/g, idbKeyValVersioned)
    .replace(/%runtimeCaching%/g, runtimeCachingLines)
    .replace(/%debugConfig%/g, debugConfig)

  // Append user script if specified
  if (appendScript !== null) {
    let userAppend
    try {
      userAppend = fs.readFileSync(appendScript, 'utf8')
    } catch (e) {
      throw new Error("Couldn't find the specified offline inject script")
    }
    swTemplate += '\n' + userAppend
  }

  // Write prepared template to a temp file for injectManifest
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatsby-sw-'))
  const tmpSwSrc = path.join(tmpDir, 'sw-template.js')
  fs.writeFileSync(tmpSwSrc, swTemplate)

  // Call injectManifest to replace self.__WB_MANIFEST with precache manifest
  const swDest = 'public/sw.js'
  const { count, size, warnings } = await workboxBuild.injectManifest({
    swSrc: tmpSwSrc,
    swDest: swDest,
    globDirectory: combinedOptions.globDirectory,
    globPatterns: combinedOptions.globPatterns,
    modifyURLPrefix: combinedOptions.modifyURLPrefix,
    dontCacheBustURLsMatching: combinedOptions.dontCacheBustURLsMatching,
    maximumFileSizeToCacheInBytes:
      combinedOptions.maximumFileSizeToCacheInBytes,
  })

  // Clean up temp file
  fs.unlinkSync(tmpSwSrc)
  fs.rmdirSync(tmpDir)

  if (warnings) warnings.forEach(warning => console.warn(warning))

  reporter.info(
    'Generated ' +
      swDest +
      ', which will precache ' +
      count +
      ' files, totaling ' +
      size +
      ' bytes.\n' +
      'The following pages will be precached:\n' +
      precachePages
        .map(p => p.replace(process.cwd() + '/public', ''))
        .join('\n')
  )
}

const MATCH_ALL_KEYS = /^/
exports.pluginOptionsSchema = function ({ Joi }) {
  return Joi.object({
    precachePages: Joi.array()
      .items(Joi.string())
      .description(
        'An array of pages whose resources should be precached by the service worker, using an array of globs'
      ),
    appendScript: Joi.string().description(
      'A file (path) to be appended at the end of the generated service worker'
    ),
    debug: Joi.boolean().description(
      'Specifies whether Workbox should show debugging output in the browser console at runtime. When undefined, defaults to showing debug messages on localhost only'
    ),
    workboxConfig: Joi.object({
      globDirectory: Joi.string(),
      globPatterns: Joi.array().items(Joi.string()),
      modifyURLPrefix: Joi.object().pattern(MATCH_ALL_KEYS, Joi.string()),
      cacheId: Joi.string(),
      dontCacheBustURLsMatching: Joi.object().instance(RegExp),
      maximumFileSizeToCacheInBytes: Joi.number(),
      runtimeCaching: Joi.array().items(
        Joi.object({
          urlPattern: Joi.object().instance(RegExp),
          handler: Joi.string().valid(
            'StaleWhileRevalidate',
            'CacheFirst',
            'NetworkFirst',
            'NetworkOnly',
            'CacheOnly'
          ),
          options: Joi.object({
            networkTimeoutSeconds: Joi.number(),
          }),
        })
      ),
    }).description(
      'Overrides workbox configuration.'
    ),
  })
}
