const { asyncHandler } = require('../utils/helpers');
const {
  canonicalType,
  loadDocument,
  createDocumentPdf,
  documentFilename,
} = require('../services/documentService');

const DOCUMENT_PERMISSIONS = {
  sale: ['sales.create', 'reports.view'],
  quotation: ['sales.create', 'reports.view'],
  'sale-return': ['sales.create', 'reports.view'],
  purchase: ['purchases.create', 'reports.view'],
  'purchase-return': ['purchases.create', 'reports.view'],
  transfer: ['stock.manage', 'reports.view'],
  adjustment: ['stock.manage', 'reports.view'],
};

function canAccessDocument(user, type) {
  const role = user?.Role;
  if (!role) return false;
  if (role.name === 'admin') return true;
  const permissions = Array.isArray(role.permissions) ? role.permissions : [];
  const allowed = DOCUMENT_PERMISSIONS[type] || [];
  return allowed.some((key) => permissions.includes(key));
}

const downloadPdf = asyncHandler(async (req, res) => {
  const type = canonicalType(req.params.type);
  if (!type) return res.status(404).json({ message: 'Unsupported document type.' });
  if (!canAccessDocument(req.user, type)) {
    return res.status(403).json({ message: 'You do not have permission to download this document.' });
  }

  const loaded = await loadDocument(type, req.params.id);
  if (!loaded) return res.status(404).json({ message: 'Document not found.' });

  const format = type === 'sale' && req.query.format === 'receipt' ? 'receipt' : 'a4';
  const buffer = await createDocumentPdf(type, loaded.record, { format });
  const filename = documentFilename(type, loaded.record, format);
  const disposition = req.query.inline === '1' ? 'inline' : 'attachment';

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(buffer.length));
  res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(buffer);
});

module.exports = { downloadPdf };
