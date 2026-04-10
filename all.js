// ============================================================================
// [重要設定] 開發者需自行替換以下的設定變量以連接至 GCP 及試算表
// ============================================================================
const CONFIG = {
    // 您的 Google Cloud OAuth 2.0 用戶端 ID
    CLIENT_ID: '1097837073531-bsn7j0qlfvduvu82re310d2nevbhqh5e.apps.googleusercontent.com',
    // 目標 Google Sheets 試算表的 ID (長字串位於網址 https://docs.google.com/spreadsheets/d/<此字串>/edit)
    SPREADSHEET_ID: '1Pegd1pck6gcvAX_bLqSGL5s4LiNrT4PEWKSK9LiALLU',

    // 試算表範圍定義 (注意名稱大小寫與標籤頁必須一字不差)
    RANGES: {
        USERS: 'Users!A2:C',          // [姓名, Email, 權限]
        TODAY: 'TodayConfig!A2:A',    // [今日開放餐廳] 唯一欄位
        MENU: 'Menu!A2:D',            // [餐廳名稱, 品名, 單價, 分類]
        REST: 'Restaurant!A2:B',      // [餐廳名稱, 說明]
        ORDERS: 'Orders!A2:F'         // [點餐時間, 訂購人 Email, 餐廳名稱, 餐點內容, 金額, 備註]
    }
};

// ============================================================================
// 全域狀態儲存
// ============================================================================
const state = {
    accessToken: null,
    user: {
        email: null,
        name: null,
        picture: null,
        role: null // "管理員" 或 "一般成員"
    },
    menuData: [],         // 所有的菜單
    restaurantMeta: {},   // 餐廳設定說明 { '大茗': '甜度...' }
    todayRestaurants: [], // 管理員設定的「今日開放餐廳名稱」字串陣列
    ordersData: [],       // 今日所有人的訂單狀況
    cart: []              // 個人購物車
};

// ============================================================================
// 初始化與登入認證 (Google Identity Services)
// ============================================================================
let tokenClient = null;

document.addEventListener('DOMContentLoaded', () => {
    // 預設與主題切換機制
    const savedTheme = localStorage.getItem('theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    const themeBtn = document.getElementById('theme-toggle');
    if (themeBtn) {
        themeBtn.innerText = savedTheme === 'dark' ? '☀️' : '🌙';
        themeBtn.addEventListener('click', () => {
            const current = document.documentElement.getAttribute('data-theme');
            const newTheme = current === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', newTheme);
            localStorage.setItem('theme', newTheme);
            themeBtn.innerText = newTheme === 'dark' ? '☀️' : '🌙';
        });
    }

    // 綁定「登入按鈕」事件，點擊後向 Google 請求 Token
    document.getElementById('google-login-btn').addEventListener('click', () => {
        // 檢查如果沒填寫 ID 或填寫的是 YOUR_C... (避免誤擋到真實 ID)
        if (!CONFIG.CLIENT_ID || CONFIG.CLIENT_ID.includes('YOUR_CLIENT_ID')) {
            alert('系統尚未配置 CLIENT_ID，程式無法運作。請開發者進入 all.js 修改。');
            return;
        }

        // 確保 Google API 腳本已經載入完畢
        if (!window.google) {
            alert('Google 登入服務載入中，請稍候再試...');
            return;
        }

        // 若尚未初始化 TokenClient，在第一次點擊時初始化
        if (!tokenClient) {
            tokenClient = google.accounts.oauth2.initTokenClient({
                client_id: CONFIG.CLIENT_ID,
                scope: 'https://www.googleapis.com/auth/spreadsheets ' +
                    'https://www.googleapis.com/auth/userinfo.email ' +
                    'https://www.googleapis.com/auth/userinfo.profile',
                callback: async (response) => {
                    if (response.error !== undefined) {
                        alert('登入過程中發生異常：' + response.error);
                        return;
                    }
                    if (response.access_token) {
                        state.accessToken = response.access_token;
                        await processLogin();
                    }
                },
            });
        }

        // 彈出 Google 登入視窗
        tokenClient.requestAccessToken();
    });
});

/**
 * 成功取回 Access Token 後開始處理解析 User Email 和認證權限的流程
 */
async function processLogin() {
    showLoading(true);
    try {
        // 1. 取得使用者基本資訊 (Email, 頭像, 姓名)
        const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${state.accessToken}` }
        });

        if (!userRes.ok) throw new Error('無法取得 Google 帳號資訊');
        const userData = await userRes.json();

        state.user.email = userData.email;
        state.user.name = userData.name;
        state.user.picture = userData.picture;

        // 2. 對比 Users 清單以判斷是否獲得授權
        const usersTable = await fetchSheetData(CONFIG.RANGES.USERS);
        const matchUserRecord = usersTable.find(row =>
            row[1] && row[1].trim().toLowerCase() === state.user.email.toLowerCase()
        );

        if (!matchUserRecord) {
            alert(`身分驗證失敗：您的 Email (${state.user.email}) 目前無存取權限。`);
            showLoading(false);
            return;
        }

        // 3. 配置該使用者權限，並切換至主要應用介面
        state.user.role = matchUserRecord[2]; // 會是 "管理員" 或是 "一般成員"

        document.getElementById('user-avatar').src = state.user.picture;
        document.getElementById('user-name').innerText = state.user.name;
        document.getElementById('user-role').innerText = state.user.role;

        document.getElementById('login-container').classList.remove('active');
        document.getElementById('app-container').classList.add('active');

        // 4. 正式載入點餐核心資料
        await refreshAllData();

    } catch (e) {
        alert('登入認證或資料讀取時出錯：' + e.message);
    } finally {
        showLoading(false);
    }
}


// ============================================================================
// Google Sheets API 溝通層
// ============================================================================

/**
 * 通用基礎 API 請求包裝
 */
async function fetchSheetAPI(endpointPath, method = 'GET', body = null) {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.SPREADSHEET_ID}/${endpointPath}`;
    const options = {
        method,
        headers: { Authorization: `Bearer ${state.accessToken}` }
    };
    if (body) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
    }
    const res = await fetch(url, options);
    const data = await res.json();

    // Authorization 逾期處置
    if (res.status === 401) {
        alert('安全憑證已過期，為了安全性，請重新整理頁面再登入一次！');
        throw new Error('Unauthorized');
    }
    // 表單或其他錯誤例外處理
    if (!res.ok) {
        throw new Error(data.error?.message || `API Error: ${res.status}`);
    }
    return data;
}

/**
 * 讀取給定 Range 資料，保證回傳一組陣列 (避免無資料時產生例外)
 */
async function fetchSheetData(range) {
    const data = await fetchSheetAPI(`values/${range}`);
    return data.values || [];
}

/**
 * 核心：一次讀取所有必備資料、渲染畫面 (TodayConfig, Menu, Orders)
 */
async function refreshAllData() {
    showLoading(true);
    try {
        const [todayRaw, menuRaw, restRaw, ordersRaw] = await Promise.all([
            fetchSheetData(CONFIG.RANGES.TODAY),
            fetchSheetData(CONFIG.RANGES.MENU),
            fetchSheetData(CONFIG.RANGES.REST),
            fetchSheetData(CONFIG.RANGES.ORDERS)
        ]);

        // 篩選有效的餐廳字串（避免到空白欄）
        state.todayRestaurants = todayRaw.map(r => r[0]).filter(Boolean);

        // 整理整份菜單 (防止缺少預設值)
        state.menuData = menuRaw.map(r => ({
            restaurant: r[0] || '',
            name: r[1] || '',
            price: parseInt(r[2] || 0),
            category: r[3] || '無分類'
        }));

        // 整理餐廳說明
        state.restaurantMeta = {};
        restRaw.forEach(r => {
            if (r[0]) state.restaurantMeta[r[0]] = r[1] || '';
        });

        // 讀取訂單 [時間, Email, 餐廳, 餐點名稱, 金額, 備註...]
        state.ordersData = ordersRaw;

        // 重新繪製 UI
        renderUI();

    } catch (e) {
        alert('資料同步失敗：' + e.message);
    } finally {
        showLoading(false);
    }
}


// ============================================================================
// UI Render 機制與按鈕行為
// ============================================================================

function renderUI() {
    // 依據角色權限，判斷是否顯示管理員區塊
    const adminTop = document.getElementById('admin-top');
    const adminBottom = document.getElementById('admin-bottom');
    if (state.user.role === '管理員') {
        adminTop.classList.remove('hidden');
        adminBottom.classList.remove('hidden');
        renderAdminCheckboxes(); // 管理員額外繪製 checkbox
    } else {
        adminTop.classList.add('hidden');
        adminBottom.classList.add('hidden');
    }

    renderMealsGrid();
    renderOrdersTable();
}

/**
 * 【管理員專用】 根據所有現有的菜單餐廳，渲染 Checkbox 選單供管理員勾選
 */
function renderAdminCheckboxes() {
    const container = document.getElementById('restaurant-checkboxes');
    container.innerHTML = '';

    // 統計共有哪些餐廳名
    const uniqueRests = [...new Set(state.menuData.map(m => m.restaurant).filter(Boolean))];

    uniqueRests.forEach(rest => {
        const isChecked = state.todayRestaurants.includes(rest) ? 'checked' : '';
        container.innerHTML += `
            <label class="checkbox-label">
                <input type="checkbox" value="${rest}" data-rest="${rest}" ${isChecked}>
                <span>${rest}</span>
            </label>
        `;
    });
}

/**
 * 渲染：今日開放的餐點列表
 */
function renderMealsGrid() {
    const container = document.getElementById('meals-container');
    const msg = document.getElementById('no-restaurant-msg');
    container.innerHTML = '';

    // 過濾出：屬於「今日開放餐廳清單中」的餐點
    const todayAvailableMenu = state.menuData.filter(m => state.todayRestaurants.includes(m.restaurant));

    if (todayAvailableMenu.length === 0) {
        msg.classList.remove('hidden');
        return;
    }

    msg.classList.add('hidden');
    window._currentMealsList = todayAvailableMenu; 
    
    // 將餐點按餐廳分類
    const restMap = {};
    todayAvailableMenu.forEach((meal, idx) => {
        if (!restMap[meal.restaurant]) restMap[meal.restaurant] = [];
        // 保留原始的 idx 以讓 submitOrder 能精準對應
        restMap[meal.restaurant].push({ ...meal, originalIndex: idx });
    });
    
    // 生成外層分組
    for (const [restName, meals] of Object.entries(restMap)) {
        const groupDiv = document.createElement('div');
        groupDiv.className = 'restaurant-group';
        
        let htmlStr = `<h3 class="restaurant-subheader">🍽️ ${restName}</h3>`;
        
        const desc = state.restaurantMeta[restName];
        if (desc) {
            htmlStr += `<div class="restaurant-desc">${desc.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>`;
        }
        
        htmlStr += `<div class="grid-container"></div>`;
        groupDiv.innerHTML = htmlStr;
        
        const grid = groupDiv.querySelector('.grid-container');
        
        meals.forEach(meal => {
            const idx = meal.originalIndex;
            const inputId = `meal-note-${idx}`;
            const card = document.createElement('div');
            card.className = 'meal-card';
            card.innerHTML = `
                <div class="flex-between">
                    <div class="meal-title">${meal.name}</div>
                    <div class="meal-price">$${meal.price}</div>
                </div>
                <div class="meal-tags">
                    <span>📌 ${meal.category}</span>
                </div>
                <input type="text" id="${inputId}" class="note-input" placeholder="可輸入備註">
                <button class="btn primary" onclick="addToCart(${idx}, '${inputId}')">➕ 加點</button>
            `;
            grid.appendChild(card);
        });
        
        container.appendChild(groupDiv);
    }
}

/**
 * 渲染：所有人的訂單表格
 */
function renderOrdersTable() {
    const tbody = document.querySelector('#orders-table tbody');
    tbody.innerHTML = '';

    if (state.ordersData.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:30px; color:#64748b;">今日尚未有人點餐</td></tr>';
        return;
    }

    state.ordersData.forEach(row => {
        // 直接顯示原始的時間字串 (yyyy/mm/dd hh:mm:ss)
        const timeDisp = row[0] || '-';

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${timeDisp}</td>
            <td>${row[1] || '-'}</td>
            <td>${row[2] || '-'}</td>
            <td>${row[3] || '-'}</td>
            <td style="font-weight: 500;">$${row[4] || '0'}</td>
            <td>${row[5] || ''}</td>
        `;
        tbody.appendChild(tr);
    });
}


// ============================================================================
// 業務邏輯執行區： 管理員操作、個人點餐操作、複製清單
// ============================================================================

/**
 * 購物車功能：將餐點加入購物車
 */
window.addToCart = function (idx, inputId) {
    const meal = window._currentMealsList[idx];
    if (!meal) return;

    // 獲取使用者當下填寫的備註
    const inputEl = document.getElementById(inputId);
    const note = inputEl ? inputEl.value.trim() : '';

    state.cart.push({ ...meal, note });
    if (inputEl) inputEl.value = ''; // 清空本卡片原本的輸入框
    
    // 更新購物車顯示
    renderCart();
};

/**
 * 購物車功能：從購物車移除
 */
window.removeFromCart = function (idx) {
    state.cart.splice(idx, 1);
    renderCart();
};

/**
 * 購物車功能：渲染與加總個人點餐畫面
 */
function renderCart() {
    const cartSec = document.getElementById('cart-section');
    if (state.cart.length === 0) {
        cartSec.classList.add('hidden');
        return;
    }
    cartSec.classList.remove('hidden');

    const tbody = document.querySelector('#cart-table tbody');
    tbody.innerHTML = '';

    let total = 0;
    state.cart.forEach((item, idx) => {
        total += item.price;
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="text-align: center;">
                <button style="background: none; border: none; font-size: 16px; cursor: pointer; opacity: 0.8; transition: 0.2s;" onmouseover="this.style.opacity='1'" onmouseout="this.style.opacity='0.8'" onclick="removeFromCart(${idx})" title="刪除">❌</button>
            </td>
            <td>${item.restaurant} - ${item.name}</td>
            <td style="font-weight: 500;">$${item.price}</td>
            <td>${item.note || ''}</td>
        `;
        tbody.appendChild(tr);
    });

    document.getElementById('cart-total-price').innerText = total;
}

/**
 * 【送出購物車】點選後將整個陣列 Bulk Append
 */
document.getElementById('confirm-cart-btn')?.addEventListener('click', async () => {
    if (state.cart.length === 0) return;

    // 產生 YYYY/MM/DD HH:mm:ss 格式
    const now = new Date();
    const timeStr = `${now.getFullYear()}/${(now.getMonth() + 1).toString().padStart(2, '0')}/${now.getDate().toString().padStart(2, '0')} ${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`;

    // Bulk Rows [時間, Email, 餐廳, 餐點內容, 金額, 備註]
    const writeValues = state.cart.map(item => [
        timeStr, state.user.email, item.restaurant, item.name, item.price, item.note
    ]);

    showLoading(true);
    try {
        await fetchSheetAPI('values/Orders!A:F:append?valueInputOption=USER_ENTERED', 'POST', {
            values: writeValues
        });

        alert(`✅ 點餐成功！ 已為您建立 ${state.cart.length} 筆點餐資料。`);
        
        // 送單後清空購物車
        state.cart = [];
        renderCart();

        // 重新讀取訂單清單
        state.ordersData = await fetchSheetData(CONFIG.RANGES.ORDERS);
        renderOrdersTable();
    } catch (e) {
        alert('❌ 點餐發生錯誤：' + e.message);
    } finally {
        showLoading(false);
    }
});

/**
 * 【管理員專用】儲存今日提供的餐廳
 */
document.getElementById('save-restaurants-btn')?.addEventListener('click', async () => {
    // 取出所有打勾的餐廳
    const checkedNodes = document.querySelectorAll('#restaurant-checkboxes input[type="checkbox"]:checked');
    const checkedValues = Array.from(checkedNodes).map(input => input.value);

    showLoading(true);
    try {
        // 第一步：清空舊有的 TodayConfig!A2:A
        await fetchSheetAPI('values/TodayConfig!A2:Z:clear', 'POST');

        // 第二步：如果管理員有打勾，則更新寫入（若全放空則不寫）
        if (checkedValues.length > 0) {
            const rowValues = checkedValues.map(rest => [rest]); // 要轉成二維矩陣 [[A], [B]]
            await fetchSheetAPI('values/TodayConfig!A2:A?valueInputOption=USER_ENTERED', 'PUT', {
                values: rowValues
            });
        }

        alert('👌 今日系統餐廳開放設定已刷新！');
        // 全部重刷
        await refreshAllData();

    } catch (e) {
        alert('❌ 儲存失敗：' + e.message);
        showLoading(false);
    }
});

/**
 * 【管理員專用】清空所有的訂單數據 (Orders 表)
 */
document.getElementById('clear-orders-btn')?.addEventListener('click', async () => {
    const ans = confirm('🚫 警告：您即將【永遠清空】試算表上所有人的點餐紀錄（僅保留標題），如果您還沒回報總金額請勿執行。 確定執行嗎？');
    if (!ans) return;

    showLoading(true);
    try {
        // 清空 Orders 表格 A2:Z 的範圍，保留 A1 原標題列
        await fetchSheetAPI('values/Orders!A2:Z:clear', 'POST');

        alert('🗑️ 當日歷史點單數據已全數安全清除。');
        // Refresh orders 
        state.ordersData = await fetchSheetData(CONFIG.RANGES.ORDERS);
        renderOrdersTable();
    } catch (e) {
        alert('❌ 清空失敗：' + e.message);
    } finally {
        showLoading(false);
    }
});

/**
 * 【一鍵複製功能】 照餐廳分類做群組總結
 */
document.getElementById('copy-orders-btn')?.addEventListener('click', () => {
    if (state.ordersData.length === 0) {
        alert('今日尚無任何點餐狀態可供複製。');
        return;
    }

    let textOut = "📋 今日點餐清單彙整確認\n==================\n";
    let grandTotal = 0;

    // 將陣列照「餐廳 (第三欄)」進行群組歸納
    const groupMap = {};
    state.ordersData.forEach(row => {
        const rest = row[2] || '未知餐廳';
        if (!groupMap[rest]) groupMap[rest] = [];
        groupMap[rest].push(row);
    });

    // 組裝文字格式
    for (const [restName, membersArr] of Object.entries(groupMap)) {
        textOut += `\n【📦 ${restName}】\n`;
        membersArr.forEach(r => {
            const price = parseInt(r[4] || 0);
            const noteText = r[5] ? ` (📝 備註: ${r[5]})` : '';
            textOut += `- ${r[3]} $${price}${noteText} / 點餐人：${r[1]}\n`;
            grandTotal += price;
        });
    }

    textOut += `\n==================\n💰 總計結帳金額: $${grandTotal}\n`;

    // 寫入剪貼簿 API
    navigator.clipboard.writeText(textOut).then(() => {
        alert('✅ 已複製清單到您的剪貼簿！可直接貼在 LINE 或對話框。');
    }).catch(err => {
        alert('瀏覽器攔截了自動複製，請自行框選複製。錯誤:' + err);
    });
});

/**
 * 【更新今日訂單】 手動點擊重新抓取 Orders 列表
 */
document.getElementById('refresh-orders-btn')?.addEventListener('click', async () => {
    showLoading(true);
    try {
        state.ordersData = await fetchSheetData(CONFIG.RANGES.ORDERS);
        renderOrdersTable();
    } catch(e) {
        alert('❌ 重新整理失敗：' + e.message);
    } finally {
        showLoading(false);
    }
});


// ============================================================================
// 通用輔助函式
// ============================================================================
function showLoading(isShowing) {
    const el = document.getElementById('loading-overlay');
    if (isShowing) el.classList.remove('hidden');
    else el.classList.add('hidden');
}
