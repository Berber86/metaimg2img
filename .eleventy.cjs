// Конфигурация Eleventy для Vercel (проект metaimg2img использует пресет eleventy):
// отдаём статику как есть — обрабатывать нечего, кроме index.html.
module.exports = function (eleventyConfig) {
  eleventyConfig.addPassthroughCopy({ css: 'css', js: 'js' });
  return {
    dir: { input: '.', output: '_site' },
  };
};
