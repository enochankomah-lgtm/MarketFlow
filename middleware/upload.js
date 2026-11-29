
const multer = require("multer");

const storage = multer.memoryStorage();

const allowedMimeTypes = new Set([
    "image/jpeg",
    "image/png",
    "image/webp"
]);

const allowedExtensions = new Set([
    ".jpg",
    ".jpeg",
    ".png",
    ".webp"
]);

const path = require("path");

const fileFilter = function (req, file, cb) {

    const mimeType = String(file.mimetype || "").toLowerCase();

    const extension = path.extname(file.originalname || "")
        .toLowerCase();

    if (
        allowedMimeTypes.has(mimeType) &&
        allowedExtensions.has(extension)
    ) {
        return cb(null, true);
    }

    return cb(
        new multer.MulterError("LIMIT_UNEXPECTED_FILE"),
        false
    );
};


// MULTER CONFIGURATION


const upload = multer({

    storage,

    fileFilter,

    limits: {
        fileSize: 5 * 1024 * 1024,
        files: 1
    }

});

module.exports = upload;
