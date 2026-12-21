const byId = (id) => document.getElementById(id);
const state = { testing: false, completing: false };

function setResult(message, type = '') {
  const target = byId('connection-result'); target.textContent = message || ''; target.className = `inline-result ${type}`.trim();
}
function databasePayload() {
  const dnsServers = byId('mongo-dns')?.value.trim() || '';
  return { mode: 'mongodb', uri: byId('mongo-uri').value.trim(), ...(dnsServers ? { dnsServers } : {}) };
}
function useExistingAdmin() {
  return Boolean(byId('use-existing-admin')?.checked);
}
function syncAdminSectionVisibility() {
  const fields = byId('admin-fields');
  if (fields) fields.classList.toggle('hidden', useExistingAdmin());
}
function adminPayload() {
  if (useExistingAdmin()) return null;
  return { name: byId('admin-name').value.trim(), email: byId('admin-email').value.trim(), password: byId('admin-password').value, confirmPassword: byId('admin-confirm-password').value, phone: byId('admin-phone').value.trim() };
}
async function testConnection() {
  if (state.testing || state.completing) return; state.testing = true; byId('test-connection').disabled = true; setResult('Connecting...');
  try {
    const result = await window.databaseSetup.testConnection(databasePayload());
    const userNote = result.success && result.hasExistingUsers
      ? ` Found ${result.existingUserCount} existing POS user(s).`
      : '';
    const message = result.success
      ? `${result.engine} ${result.version} connected (${result.database}). ${result.transactionCapable ? 'Transactions ready.' : 'Standalone server: configure a replica set before setup.'}${userNote}`
      : result.message || 'Connection failed.';
    setResult(message, result.success && result.transactionCapable ? 'success' : 'error');

    const notice = byId('existing-users-notice');
    if (notice) {
      if (result.success && result.hasExistingUsers) {
        byId('existing-users-title').textContent = `${result.existingUserCount} existing POS user account(s) found`;
        byId('existing-users-copy').textContent = 'Check the box below to sign in with existing accounts, or leave it unchecked to create/update the administrator entered here.';
        notice.classList.remove('hidden');
        if (!byId('admin-password').value && !byId('admin-confirm-password').value) {
          byId('use-existing-admin').checked = true;
          syncAdminSectionVisibility();
        }
      } else {
        notice.classList.add('hidden');
        if (result.success && result.existingUserCount === 0) {
          byId('use-existing-admin').checked = false;
          syncAdminSectionVisibility();
        }
      }
    }
  } catch (error) { setResult(error.message || String(error), 'error'); }
  finally { state.testing = false; byId('test-connection').disabled = false; }
}
function validateForm() {
  const database = databasePayload(); const admin = adminPayload();
  if (!/^mongodb(\+srv)?:\/\//i.test(database.uri)) throw new Error('Enter a valid MongoDB connection URI.');
  if (admin) {
    if (!admin.name) throw new Error('Enter the POS administrator name.');
    if (!/^\S+@\S+\.\S+$/.test(admin.email)) throw new Error('Enter a valid POS administrator email.');
    if (admin.password.length < 8) throw new Error('The POS administrator password must contain at least 8 characters.');
    if (admin.password !== admin.confirmPassword) throw new Error('The POS administrator passwords do not match.');
  }
  return { database, admin };
}
async function completeSetup() {
  if (state.completing) return; let payload;
  try { payload = validateForm(); } catch (error) { setResult(error.message, 'error'); return; }
  state.completing = true; byId('complete-setup').disabled = true; byId('test-connection').disabled = true;
  byId('progress-overlay').classList.remove('hidden'); byId('progress-message').textContent = 'Validating and initializing MongoDB...';
  try {
    const result = await window.databaseSetup.complete(payload);
    if (!result.success) throw new Error(`${result.message || 'Setup failed.'}${result.restartRequired ? ' Restart the application before trying a different database configuration.' : ''}`);
    byId('progress-message').textContent = 'Database ready. Opening the POS...';
  } catch (error) {
    byId('progress-overlay').classList.add('hidden'); setResult(error.message || String(error), 'error'); state.completing = false;
    byId('complete-setup').disabled = false; byId('test-connection').disabled = false;
  }
}
document.querySelectorAll('[data-toggle-password]').forEach((button) => button.addEventListener('click', () => {
  const target = byId(button.dataset.togglePassword); const showing = target.type === 'text'; target.type = showing ? 'password' : 'text'; button.textContent = showing ? 'Show' : 'Hide';
}));
byId('use-existing-admin')?.addEventListener('change', syncAdminSectionVisibility);
syncAdminSectionVisibility();
byId('test-connection').addEventListener('click', testConnection);
byId('complete-setup').addEventListener('click', completeSetup);
const startupMessage = new URLSearchParams(window.location.search).get('message');
if (startupMessage) { byId('startup-message').textContent = startupMessage; byId('startup-message').classList.remove('hidden'); }
