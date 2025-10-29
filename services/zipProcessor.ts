// This function offloads the heavy ZIP processing to a Web Worker
// to prevent the UI from freezing with large files.

export const processZipFile = (file: File): Promise<{ blob: Blob; preview: string; }> => {
    // The worker code is inlined as a string to create a Blob.
    // This avoids cross-origin issues when loading the worker script
    // in sandboxed environments.
    const workerCode = `
        // Use importScripts for classic workers, as 'import' is for module workers.
        self.importScripts('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');

        const processZipFileInWorker = async (file) => {
            let zip;
            try {
                // Access JSZip from the global scope (self) after importScripts.
                zip = await self.JSZip.loadAsync(file);
            } catch (e) {
                throw new Error('Invalid ZIP file. The file may be corrupt or not a valid ZIP archive.');
            }
            
            // Backslashes in the regex need to be escaped for the string literal.
            const langFileRegex = /([a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,4})?)\\/trunk\\/opus_jsons\\/.+\\/source\\.json$/;

            const sourceFilePromises = [];

            zip.forEach((relativePath, zipEntry) => {
                const match = relativePath.match(langFileRegex);
                if (match && !zipEntry.dir) {
                    const lang = match[1];
                    const promise = (async () => {
                        try {
                            const content = await zipEntry.async('string');
                            const jsonData = JSON.parse(content);

                            let translationData;

                            if (Array.isArray(jsonData)) {
                                for (const item of jsonData) {
                                    if (typeof item.key !== 'string' || typeof item.value !== 'string') {
                                        throw new Error("contains an item with missing or invalid 'key' or 'value' fields.");
                                    }
                                }
                                translationData = jsonData;
                            } else if (typeof jsonData === 'object' && jsonData !== null) {
                                translationData = Object.entries(jsonData).map(([key, value]) => {
                                    if (typeof value !== 'string') {
                                        throw new Error("contains a non-string value for key '" + key + "'.");
                                    }
                                    return { key, value };
                                });
                            } else {
                                throw new Error('is not in a supported format. It must be a JSON array of objects (e.g., [{"key": "a", "value": "b"}]) or a single JSON object (e.g., {"a": "b"}).');
                            }
                            
                            return { lang, data: translationData };

                        } catch (e) {
                             let errorMessage = e.message;
                             if (e.name === 'SyntaxError') {
                                 errorMessage = 'The file contains invalid JSON.';
                             }
                             throw new Error("Error processing file for language '" + lang + "' (" + relativePath + "): " + errorMessage);
                        }
                    })();
                    sourceFilePromises.push(promise);
                }
            });

            if (sourceFilePromises.length === 0) {
                throw new Error("No valid 'source.json' files found. Ensure the ZIP file has the correct structure (e.g., 'en-US/trunk/opus_jsons/.../source.json').");
            }

            const allLanguageData = await Promise.all(sourceFilePromises);

            const mergedData = new Map();

            for (const { lang, data } of allLanguageData) {
                for (const item of data) {
                    if (!mergedData.has(item.key)) {
                        mergedData.set(item.key, {});
                    }
                    const keyEntry = mergedData.get(item.key);
                    if (!keyEntry[lang]) {
                        keyEntry[lang] = item.value;
                    }
                }
            }
            
            const sortedKeys = Array.from(mergedData.keys()).sort();

            const finalResult = sortedKeys.map(key => ({
                key,
                ...mergedData.get(key)
            }));
            
            const fullJsonString = JSON.stringify(finalResult, null, 2);
            const blob = new Blob([fullJsonString], { type: 'application/json' });

            const PREVIEW_LENGTH = 20000;
            let preview = fullJsonString;

            if (fullJsonString.length > PREVIEW_LENGTH) {
                preview = fullJsonString.substring(0, PREVIEW_LENGTH) + '\\n\\n[...]\\n\\n--- CONTENT TRUNCATED ---\\n\\nThe full file is available for download.';
            }

            return { blob, preview };
        };

        self.onmessage = async (event) => {
            const file = event.data;
            try {
                const result = await processZipFileInWorker(file);
                // Post the result object back to the main thread.
                // The Blob is sent via structured cloning, which is an efficient
                // way to copy binary data between threads. Blobs are not "transferable",
                // so we don't provide the second argument to postMessage.
                self.postMessage({ type: 'success', result });
            } catch (e) {
                const errorMessage = e.message || 'An unknown worker error occurred.';
                self.postMessage({ type: 'error', error: errorMessage });
            }
        };
    `;

    return new Promise((resolve, reject) => {
        const blob = new Blob([workerCode], { type: 'application/javascript' });
        const workerUrl = URL.createObjectURL(blob);
        
        const worker = new Worker(workerUrl);

        const cleanup = () => {
            URL.revokeObjectURL(workerUrl);
            worker.terminate();
        };

        worker.onmessage = (event: MessageEvent) => {
            const { type, result, error } = event.data;
            if (type === 'success') {
                resolve(result);
            } else if (type === 'error') {
                reject(new Error(error));
            }
            cleanup();
        };

        worker.onerror = (event: ErrorEvent) => {
            reject(new Error(`An error occurred in the processing worker: ${event.message}`));
            cleanup();
        };

        worker.postMessage(file);
    });
};