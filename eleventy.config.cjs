// Конфигурация Eleventy для Vercel (пресет eleventy):
// сайт полностью статический — переносим css/js как есть, README не публикуем.
module.exports = function (eleventyConfig) {
  eleventyConfig.addPassthroughCopy('css/**/*');
  eleventyConfig.addPassthroughCopy('js/**/*');
  eleventyConfig.ignores.add('README.md');
  return {
    dir: { input: '.', output: '_site' },
  };
};
