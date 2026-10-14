module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    // Compiled tests lose ts-jest's mock hoisting and duplicate the source suites.
    testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  };
