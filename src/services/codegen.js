const logger = require('../utils/logger');

// Claude AI code generation service
// Takes requirements markdown → returns generated web app files

class CodegenService {
  constructor(config) {
    this.config = config;
  }

  async generateApp(requirementsMarkdown) {
    // TODO: Call Anthropic SDK with requirementsMarkdown as prompt
    //       Parse structured response into file tree: [{ path, content }]
    //       Return array of { path, content } file objects
    logger.info('[CodegenService] generateApp() - not yet implemented');
    throw new Error('Not implemented');
  }
}

module.exports = CodegenService;
