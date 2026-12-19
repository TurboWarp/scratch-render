const CopyWebpackPlugin = require('copy-webpack-plugin');
const path = require('path');

const base = {
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    devtool: 'cheap-module-source-map',
    module: {
        rules: [
            {
                test: /\.woff2$/,
                type: 'asset/inline'
            },
            {
                resourceQuery: /raw/,
                type: 'asset/source'
            },
            {
                test: /\.mp3$/,
                type: 'asset/resource'
            }
        ]
    }
};

module.exports = [
    // Playground
    Object.assign({}, base, {
        name: 'playground',
        target: 'web',
        devServer: {
            static: false,
            host: '0.0.0.0',
            port: process.env.PORT || 8361
        },
        entry: {
            playground: './src/playground/playground.js',
            queryPlayground: './src/playground/queryPlayground.js'
        },
        output: {
            path: path.resolve('playground'),
            filename: '[name].js'
        },
        plugins: [
            new CopyWebpackPlugin({
                patterns: [
                    {
                        context: 'src/playground',
                        from: '*.+(html|css)'
                    }
                ]
            })
        ]
    }),
    // Used by the integration tests
    Object.assign({}, base, {
        target: 'web',
        entry: {
            'scratch-render': {
                import: './src/index.js',
                library: {
                    name: 'ScratchRender',
                    type: 'umd'
                }
            },
            'scratch-storage': {
                import: '@turbowarp/scratch-storage',
                library: {
                    name: 'ScratchStorage',
                    type: 'umd'
                }
            },
            'scratch-vm': {
                import: 'scratch-vm',
                library: {
                    name: 'VirtualMachine',
                    type: 'umd'
                }
            }
        },
        output: {
            path: path.resolve('playground'),
            filename: '[name].js'
        }
    })
];
