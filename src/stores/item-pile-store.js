import { get, writable } from "svelte/store";
import { TJSDocument } from "#runtime/svelte/store/fvtt/document";
import CONSTANTS from "../constants/constants.js";
import * as Utilities from "../helpers/utilities.js";
import * as PileUtilities from "../helpers/pile-utilities.js";
import * as SharingUtilities from "../helpers/sharing-utilities.js";
import * as Helpers from "../helpers/helpers.js";
import ItemPileSocket, { InterfaceTracker } from "../socket.js";
import { PileAttribute, PileItem } from "./pile-item.js";
import DropCurrencyDialog from "../applications/dialogs/drop-currency-dialog/drop-currency-dialog.js";
import { SYSTEMS } from "../systems.js";
import ItemInteractions from "../applications/item-interactions.js";

const __STORES__ = new Map();

function resolveContainer(containerID, itemById) {
	if (!containerID) return null;
	return itemById.get(containerID) ?? null;
}

function pushSubItem(subItemsByContainer, container, item) {
	const existing = subItemsByContainer.get(container);
	if (existing) {
		existing.push(item);
		return;
	}
	subItemsByContainer.set(container, [item]);
}

function compareSubItems(a, b) {
	if (a?.attribute?.exchangeRate && b?.attribute?.exchangeRate) {
		return b.attribute.exchangeRate - a.attribute.exchangeRate;
	}
	return get(a.name).localeCompare(get(b.name));
}

export default class ItemPileStore {

	constructor(application, source, recipient = false, { recipientPileData = false } = {}) {

		this.subscriptions = [];

		this.interactionId = foundry.utils.randomID();
		this.application = application;

		this.uuid = Utilities.getUuid(source);
		this.actor = Utilities.getActor(source);
		this.document = new TJSDocument(this.actor);

		this.recipient = recipient ? Utilities.getActor(recipient) : false;
		this.recipientDocument = recipient ? new TJSDocument(this.recipient) : new TJSDocument();

		this.pileData = writable({});
		this.shareData = writable({});

		this.recipientPileData = writable(recipientPileData || {});
		this.recipientShareData = writable({});

		this.deleted = writable(false);

		this.search = writable("");
		this.editQuantities = writable(true);

		this.allItems = writable([]);
		this.attributes = writable([]);

		this.items = writable([]);
		this.visibleItems = writable([]);

		this.pileCurrencies = writable([]);
		this.recipientCurrencies = writable([]);

		this.currencies = writable([]);
		this.allCurrencies = writable([]);

		this.itemsPerCategory = writable({});
		this.categories = writable([]);
		this.itemCategories = writable([]);

		this.numItems = writable(0);
		this.numCurrencies = writable(0);

		this.name = writable("");
		this.img = writable("");

		__STORES__.set(this.uuid, this);

	}

	get ItemClass() {
		return PileItem;
	};

	get AttributeClass() {
		return PileAttribute;
	};

	get searchDelay() {
		return 200;
	}

	static make(...args) {
		const store = new this(...args)
		store.setupStores();
		store.setupSubscriptions();
		return store;
	}

	static getStore(actor) {
		if (!actor) return undefined;
		const uuid = Utilities.getUuid(actor);
		if (__STORES__.has(uuid)) return __STORES__.get(uuid);
		if (actor.parent) {
			const parentUuid = Utilities.getUuid(actor.parent);
			if (__STORES__.has(parentUuid)) return __STORES__.get(parentUuid);
		}
		if (actor.actor) {
			const actorUuid = Utilities.getUuid(actor.actor);
			if (__STORES__.has(actorUuid)) return __STORES__.get(actorUuid);
		}
		if (actor.token) {
			const tokenUuid = Utilities.getUuid(actor.token);
			if (__STORES__.has(tokenUuid)) return __STORES__.get(tokenUuid);
		}
		return undefined;
	}

	static notifyChanges(event, actor, ...args) {
		for (const store of __STORES__.values()) {
			if (!store[event]) continue;
			const actorObj = Utilities.getActor(actor);
			const matches = (
				store.actor === actor ||
				store.actor === actorObj ||
				store.actor === actor?.actor ||
				store.actor === actor?.parent?.actor ||
				store.uuid === Utilities.getUuid(actor) ||
				store.uuid === Utilities.getUuid(actorObj) ||
				store.uuid === Utilities.getUuid(actor?.parent) ||
				store.uuid === Utilities.getUuid(actor?.actor)
			);
			if (matches) {
				store[event](...args);
			}
		}
	}

	static notifyAllOfChanges(event, ...args) {
		for (const store of __STORES__.values()) {
			if (store[event]) {
				store[event](...args);
			}
		}
	}

	async onDropFolder(data) {

		let droppedFolder = await foundry.utils.fromUuid(data.uuid);
		if (!droppedFolder) return;
		let itemsToAdd = [];
		let currenciesToAdd = [];

		const folders = [droppedFolder].concat(droppedFolder.getSubfolders(true));

		for (const folder of folders) {
			switch (folder.type) {
				case "Item":
					let itemResults = [];
					for (let item of folder.contents) {
						let result = await foundry.utils.fromUuid(item.uuid);
						itemResults.push(result)
					}
					itemsToAdd = itemsToAdd.concat(itemResults.deepFlatten());
					break;
				case "RollTable":
					let results = await this.onDropRollTables(folder.contents);
					itemsToAdd = itemsToAdd.concat(results.items);
					currenciesToAdd = currenciesToAdd.concat(results.currencies);
					break;
				default:
					Helpers.custom_warning(game.i18n.format("ITEM-PILES.Warnings.DroppedFolderNotSupported", { type: folder.type }), true)
					return;
			}
		}
		if (itemsToAdd.length > 0) {
			await game.itempiles.API.addItems(this.actor, itemsToAdd);
		}
		if (currenciesToAdd.length > 0) {
			await game.itempiles.API.addCurrencies(this.actor, PileUtilities.getStringFromCurrencies(currenciesToAdd))
		}
	}

	async onDropRollTables(tables) {
		let rollTableResults = {
			items: [],
			currencies: []
		};
		for (let rollTable of tables) {
			let result = await PileUtilities.rollTable({ tableUuid: rollTable.uuid });
			rollTableResults.items = rollTableResults.items.concat(result.items);
			rollTableResults.currencies = rollTableResults.currencies.concat(result.currencies);
		}
		return rollTableResults;
	}

	async onDrop(data) {

		if (data.type === "Folder" && game.user.isGM) {
			return this.onDropFolder(data);
		}

		if (data.type === "RollTable" && game.user.isGM) {
			let results = await this.onDropRollTables([data]);
			if (results.items.length > 0) {
				await game.itempiles.API.addItems(this.actor, results.items);
			}
			if (results.currencies.length > 0) {
				await game.itempiles.API.addCurrencies(this.actor, PileUtilities.getStringFromCurrencies(results.currencies))
			}
			return;
		}

		if (data.type === "Actor" && game.user.isGM) {
			const newRecipient = data.uuid
				? await foundry.utils.fromUuid(data.uuid)
				: game.actors.get(data.id);
			if (!newRecipient) return;
			return this.updateRecipient(newRecipient);
		}

		if (data.type !== "Item") {
			Helpers.custom_warning(game.i18n.format("ITEM-PILES.Warnings.DroppedIsNotItem", { type: data.type }), true)
			return false;
		}

		const item = await Item.implementation.fromDropData(data);
		const itemData = item.toObject();

		if (!itemData) {
			console.error(data);
			throw Helpers.custom_error("Something went wrong when dropping this item!")
		}

		if (!PileUtilities.isItemValidBasedOnProperties(this.actor, itemData) && !game.user.isGM) {
			Helpers.custom_warning(game.i18n.localize("ITEM-PILES.Warnings.ItemPileInvalidItemDropped"), true)
			return false;
		}

		const source = Utilities.getSourceActorFromDropData(data);

		if (!source && !game.user.isGM) {
			Helpers.custom_warning(game.i18n.localize("ITEM-PILES.Errors.NoSourceDrop"), true);
			return false;
		}

		if (PileUtilities.isItemPileMerchant(this.actor) && !(game.user.isGM || this.actor.isOwner)) {
			Helpers.custom_warning(game.i18n.localize("ITEM-PILES.Warnings.NoMerchantOwnership"), true);
			return;
		}
		return ItemInteractions._dropItem({
			source: source,
			target: this.actor,
			itemData: {
				item: itemData, quantity: 1, uuid: data.uuid
			}
		});
	}

	setupStores() {

		this.pileData.set(PileUtilities.getActorFlagData(this.actor));
		this.shareData.set(SharingUtilities.getItemPileSharingData(this.actor));

		this.recipientPileData.set(this.recipient ? PileUtilities.getActorFlagData(this.recipient) : {});
		this.recipientShareData.set(this.recipient ? SharingUtilities.getItemPileSharingData(this.recipient) : {});

		this.deleted.set(false);

		this.search.set("");
		this.editQuantities.set(!this.recipient);

		this.allItems.set([]);
		this.attributes.set([]);

		this.items.set([]);
		this.visibleItems.set([]);

		this.pileCurrencies.set(PileUtilities.getActorCurrencies(this.actor, { getAll: true, includeHolders: true }));
		this.recipientCurrencies.set(this.recipient ? PileUtilities.getActorCurrencies(this.recipient, { getAll: true, includeHolders: true }) : []);

		this.currencies.set([]);
		this.allCurrencies.set([]);

		this.itemsPerCategory.set({});
		this.categories.set([]);
		this.itemCategories.set([]);

		this.numItems.set(0);
		this.numCurrencies.set(0);

		this.name.set("");
		this.img.set("");

	}

	getActorImage() {
		return this.actor.img;
	}

	setupSubscriptions() {

		this.subscribeTo(this.document, (doc, update) => {
			if (update.action.includes("delete")) return;
			const updateData = update.data?.[0] ?? {};
			if (foundry.utils.hasProperty(updateData, CONSTANTS.FLAGS.SHARING)) {
				this.shareData.set(SharingUtilities.getItemPileSharingData(this.actor));
				this.refreshItems();
			}
			if (foundry.utils.hasProperty(updateData, CONSTANTS.FLAGS.PILE)) {
				this.pileData.set(PileUtilities.getActorFlagData(this.actor));
				this.pileCurrencies.set(PileUtilities.getActorCurrencies(this.actor, { getAll: true, includeHolders: true }));
				this.refreshItems();
			}
			this.name.set(this.actor.name);
			this.img.set(this.getActorImage());
		});

		if (this.recipientDocument) {
			this.subscribeTo(this.recipientDocument, (doc, update) => {
				if (update.action.includes("delete")) return;
				const updateData = update.data?.[0] ?? {};
				if (foundry.utils.hasProperty(updateData, CONSTANTS.FLAGS.SHARING)) {
					this.recipientShareData.set(SharingUtilities.getItemPileSharingData(this.recipient));
					this.refreshItems();
				}
				if (foundry.utils.hasProperty(updateData, CONSTANTS.FLAGS.PILE)) {
					this.recipientPileData.set(PileUtilities.getActorFlagData(this.recipient));
					this.recipientCurrencies.set(PileUtilities.getActorCurrencies(this.recipient, { getAll: true, includeHolders: true }));
					this.refreshItems();
				}
			});
		}

		this.subscribeTo(this.allItems, () => {
			this.refreshItems();
		});
		this.subscribeTo(this.attributes, () => {
			this.refreshItems();
		});

		const filterDebounce = foundry.utils.debounce(() => {
			this.refreshItems();
		}, this.searchDelay);
		this.subscribeTo(this.search, (val) => {
			filterDebounce()
		});

		this.populateItems();

	}

	populateItems() {

		const items = get(this.allItems);
		const attributes = get(this.attributes);

		const pileData = PileUtilities.isValidItemPile(this.actor) || !this.recipient ? get(this.pileData) : get(this.recipientPileData);

		const pileItems = PileUtilities.getActorItems(this.actor, { itemFilters: pileData.overrideItemFilters });

		pileItems.forEach(item => {
			if (items.some(existingItem => existingItem.item === item)) return;
			items.push(new this.ItemClass(this, item));
		});

		PileUtilities.getActorCurrencies(this.actor, { forActor: this.recipient, getAll: true }).forEach(currency => {
			if (currency.type === "item") {
				const currencyItems = currency.items?.length ? currency.items : (currency.item ? [currency.item] : []);
				currencyItems.forEach(curItem => {
					if (!curItem) return;
					if (items.some(existingItem => existingItem.item === curItem || existingItem.id === curItem.id)) return;
					items.push(new this.ItemClass(this, curItem, true, !!currency?.secondary));
				});
			} else {
				if (attributes.some(existingAttribute => existingAttribute.path === currency.path)) return;
				attributes.push(new this.AttributeClass(this, currency, true, !!currency?.secondary));
			}
		});

		if (SYSTEMS.DATA.ITEM_TYPE_HANDLERS) {

			const groupedItems = items.filter(item => {
				return Utilities.hasItemTypeHandler(CONSTANTS.ITEM_TYPE_METHODS.HAS_CURRENCY, item.type);
			});

			groupedItems.forEach((containerPileItem) => {
				PileUtilities.getCurrenciesInItem(containerPileItem.item, {
					forActor: this.recipient,
					getAll: false
				}).forEach(currency => {
					if (currency.type !== "item" && !PileUtilities.isHolderOnlyCurrency(this.actor, currency.path)) {
						if (attributes.some(existingAttribute => existingAttribute.path === currency.path && existingAttribute.parent === containerPileItem.item)) return;
						const currencyPileItem = new this.AttributeClass(this, currency, true, !!currency?.secondary, containerPileItem)
						currencyPileItem.containerID.set(containerPileItem.item.id);
						attributes.push(currencyPileItem);
					}
				});
			});

		}

		this.allItems.set(items);
		this.attributes.set(attributes);

	}

	updateUnlinkedToken() {
		this.pileData.set(PileUtilities.getActorFlagData(this.actor));
		this.shareData.set(SharingUtilities.getItemPileSharingData(this.actor));
		this.allItems.set([]);
		this.attributes.set([]);
		this.populateItems();
		this.refreshItems();
	}

	updateSource(newSource) {
		this.unsubscribe();
		__STORES__.delete(this.uuid);
		this.uuid = Utilities.getUuid(newSource);
		this.actor = Utilities.getActor(newSource);
		this.document.set(this.actor);
		__STORES__.set(this.uuid, this);
		this.setupStores();
		this.setupSubscriptions();
	}

	updateRecipient(newRecipient) {
		this.recipient = newRecipient;
		this.recipientDocument.set(this.recipient);
		this.unsubscribe();
		this.setupStores();
		this.setupSubscriptions();
	}

	visibleItemFilterFunction(entry, actorIsMerchant, pileData, recipientPileData) {
		const itemFlagData = entry.itemFlagData ? get(entry.itemFlagData) : {};
		return !entry.isCurrency
			&& (this.actor.isOwner || !actorIsMerchant || !itemFlagData?.hidden);
	}

	itemSortFunction(a, b, inverse) {
		return (b.item.name > a.item.name ? -1 : 1) * (inverse ? -1 : 1);
	}

	refreshItems() {
		const allItems = get(this.allItems);
		const allAttributes = get(this.attributes);
		const pileData = get(this.pileData);
		const recipientPileData = this.recipient ? PileUtilities.getActorFlagData(this.recipient) : {};
		const actorIsMerchant = PileUtilities.isItemPileMerchant(this.actor, pileData);

		const itemById = new Map();
		for (const item of allItems) {
			if (item.id) itemById.set(item.id, item);
		}

		const subItemsByContainer = new Map();
		const groupedItems = [];

		for (const item of allItems) {
			const container = resolveContainer(get(item.containerID), itemById);
			if (container) {
				pushSubItem(subItemsByContainer, container, item);
				continue;
			}
			groupedItems.push(item);
		}

		const groupedAttributes = [];

		for (const attribute of allAttributes) {
			const container = resolveContainer(get(attribute.containerID), itemById);
			if (container) {
				pushSubItem(subItemsByContainer, container, attribute);
				continue;
			}
			groupedAttributes.push(attribute);
		}

		for (const item of allItems) {
			const subItems = subItemsByContainer.get(item);
			if (subItems) {
				subItems.sort(compareSubItems);
				item.subItems.set(subItems);
			} else {
				item.subItems.set([]);
			}
		}

		if (get(this.search)) {
			for (const entry of allItems) entry.filter();
			for (const entry of allAttributes) entry.filter();
		}

		const visibleItems = groupedItems
			.filter(entry => this.visibleItemFilterFunction(entry, actorIsMerchant, pileData, recipientPileData))
			.filter(entry => !get(entry.filtered))
			.sort((a, b) => this.itemSortFunction(a, b));

		const itemCurrencies = groupedItems.filter(entry => entry.isCurrency && !entry.isSecondaryCurrency);
		const secondaryItemCurrencies = groupedItems.filter(entry => entry.isSecondaryCurrency);

		this.numItems.set(visibleItems.filter(entry => get(entry.quantity) > 0).length);
		this.visibleItems.set(visibleItems);
		this.items.set(visibleItems);

		const allCurrencies = [
			...groupedAttributes.filter(entry => !entry.isSecondaryCurrency),
			...itemCurrencies,
			...groupedAttributes.filter(entry => entry.isSecondaryCurrency),
			...secondaryItemCurrencies
		];

		this.numCurrencies.set(allCurrencies.filter(entry => get(entry.quantity) > 0).length);
		this.currencies.set(allCurrencies.filter(entry => !get(entry.filtered)));
		this.allCurrencies.set(allCurrencies);

		const categoryIndex = {};
		for (const item of allItems) {
			const category = get(item.category);
			if (!categoryIndex[category.type]) {
				categoryIndex[category.type] = { ...category };
			}
		}
		this.itemCategories.set(Object.values(categoryIndex).sort((a, b) => a.label.localeCompare(b.label)));

		const itemsPerCategory = {};
		for (const item of visibleItems) {
			const category = get(item.category);
			if (!itemsPerCategory[category.type]) {
				itemsPerCategory[category.type] = {
					service: category.service,
					type: category.type,
					label: category.label,
					items: []
				};
			}
			itemsPerCategory[category.type].items.push(item);
		}

		for (const category of Object.values(itemsPerCategory)) {
			category.items.sort((a, b) => a.item.name.localeCompare(b.item.name));
		}

		this.itemsPerCategory.set(itemsPerCategory);

		this.categories.set(Object.values(itemsPerCategory).map(category => ({
			service: category.service,
			label: category.label,
			type: category.type
		})).sort((a, b) => a.label.localeCompare(b.label)));
	}

	createItem(item) {
		this.refreshHeldCurrencies();
		if (PileUtilities.isItemInvalid(this.actor, item)) return;
		const items = get(this.allItems);
		const isCurrency = PileUtilities.isItemCurrency(item);
		const deletedItems = items
			.filter(it => it.id === null)
			.map(it => ({
				pileItem: it,
				...it.similarities
			}));
		const previouslyDeletedItem = Utilities.findSimilarItem(deletedItems, item);
		if (previouslyDeletedItem) {
			previouslyDeletedItem.pileItem.isCurrency = isCurrency;
			previouslyDeletedItem.pileItem.setup(item);
			if (previouslyDeletedItem.pileItem.setupProperties) {
				previouslyDeletedItem.pileItem.setupProperties();
			}
		} else {
			items.push(new this.ItemClass(this, item, isCurrency));
		}
		this.allItems.set([...items]);
		this.refreshItems();
	}

	deleteItem(item) {
		this.refreshHeldCurrencies();
		if (PileUtilities.isItemInvalid(this.actor, item)) return;
		const items = get(this.allItems);
		const pileItem = items.find(pileItem => pileItem.id === item.id);
		if (!pileItem) return;
		pileItem.unsubscribe();
		if (get(this.editQuantities) || !InterfaceTracker.isOpened(this.application.id)) {
			items.splice(items.indexOf(pileItem), 1);
			this.allItems.set([...items]);
			this.refreshItems();
		} else {
			pileItem.id = null;
			pileItem.quantity.set(0);
			pileItem.quantityLeft.set(0);
			this.refreshItems();
		}
	}

	updateItem() {
		this.refreshHeldCurrencies();
	}

	refreshHeldCurrencies() {
		for (const attribute of get(this.attributes)) {
			attribute.refreshHeldQuantity?.();
		}
	}

	getSimilarItem(item) {
		const items = get(this.allItems).map(item => item.item);
		return Utilities.findSimilarItem(items, item, get(this.pileData));
	}

	delete() {
		this.deleted.set(true);
	}

	async update() {

		const itemsToUpdate = [];
		const itemsToDelete = [];
		const attributesToUpdate = {};

		const items = get(this.allItems).filter(item => item.id);
		for (let item of items) {
			const itemQuantity = get(item.quantity);
			if (itemQuantity === 0) {
				itemsToDelete.push(item.id);
			} else {
				if (PileUtilities.canItemStack(item.item, this.actor)) {
					itemsToUpdate.push(Utilities.setItemQuantity({ _id: item.id }, itemQuantity));
				}
			}
		}

		// Only edited rows are saved, each onto what it shows: the pile, a container, or the pile's holders.
		const pileQuantities = {};
		const heldQuantities = {};
		const containerUpdates = new Map();
		for (const attribute of get(this.attributes)) {
			const quantity = get(attribute.quantity);
			const document = attribute.parent;
			if (document === this.actor) pileQuantities[attribute.path] = quantity;
			if (attribute.readQuantity() === quantity) continue;
			if (document !== this.actor) {
				const update = containerUpdates.get(document.id) ?? { _id: document.id };
				update[attribute.path] = quantity;
				containerUpdates.set(document.id, update);
			} else if (attribute.isHeld) {
				heldQuantities[attribute.path] = quantity;
			} else {
				attributesToUpdate[attribute.path] = quantity;
			}
		}

		const pileSharingData = SharingUtilities.getItemPileSharingData(this.actor);

		if (!foundry.utils.isEmpty(attributesToUpdate)) {
			await PileUtilities.updateDocumentAttributes(this.actor, attributesToUpdate);
		}
		if (containerUpdates.size) {
			await this.actor.updateEmbeddedDocuments("Item", Array.from(containerUpdates.values()));
		}
		if (!foundry.utils.isEmpty(heldQuantities)) {
			await game.itempiles.API.setAttributes(this.actor, heldQuantities, { interactionId: this.interactionId });
		}
		if (pileSharingData?.currencies) {
			pileSharingData.currencies = pileSharingData.currencies.map(currency => {
				if (pileQuantities[currency.path] !== undefined) {
					currency.actors = currency.actors.map(actor => {
						actor.quantity = Math.max(0, Math.min(actor.quantity, pileQuantities[currency.path]));
						return actor;
					})
				}
				return currency;
			})
		}

		await this.actor.updateEmbeddedDocuments("Item", itemsToUpdate);
		await this.actor.deleteEmbeddedDocuments("Item", itemsToDelete);
		if (pileSharingData?.items) {
			pileSharingData.items = pileSharingData.items.map(item => {
				const sharingItem = itemsToUpdate.find(update => update._id === item.id);
				if (sharingItem) {
					item.actors = item.actors.map(actor => {
						actor.quantity = Math.max(0, Math.min(actor.quantity, sharingItem.quantity));
						return actor;
					})
				}
				return item;
			})
		}

		await SharingUtilities.updateItemPileSharingData(this.actor, pileSharingData);

		this.refreshItems();

		Helpers.custom_notify(game.i18n.localize("ITEM-PILES.Notifications.UpdateItemPileSuccess"));

	}

	async consolidate() {
		const items = Array.from(this.actor.items);
		if (!items.length) return;

		const containerIdsWithChildren = new Set(
			items.map(it => it.system?.containerId).filter(Boolean)
		);

		const groups = [];
		for (const item of items) {
			if (PileUtilities.isItemInvalid(this.actor, item)) continue;
			if (!Utilities.isItemStackable(item) && !PileUtilities.isItemCurrency(item)) continue;
			if (item.system?.containerId || containerIdsWithChildren.has(item.id)) continue;

			const itemFlagData = PileUtilities.getItemFlagData(item);
			if (itemFlagData?.vaultExpander) continue;

			const itemData = item instanceof Item ? item.toObject() : item;
			if (CONSTANTS.ITEM_FORCED_UNIQUE_KEYS.some(prop => foundry.utils.getProperty(itemData, prop))) continue;

			const cost = Number(Utilities.getItemCost(itemData) ?? itemData.system?.cost ?? 0);
			const weight = Number(itemData.system?.weight ?? 0);
			const description = String(itemData.system?.description ?? "").trim();

			const existingGroup = groups.find(group => {
				return group.cost === cost
					&& group.weight === weight
					&& group.description === description
					&& !Utilities.areItemsDifferent(group.primaryData, itemData);
			});

			if (existingGroup) {
				existingGroup.items.push(item);
			} else {
				groups.push({
					primaryData: itemData,
					cost,
					weight,
					description,
					items: [item]
				});
			}
		}

		const itemsToUpdate = [];
		const itemsToDelete = [];

		for (const group of groups) {
			if (group.items.length > 1) {
				const primary = group.items[0];
				const totalQuantity = group.items.reduce((sum, item) => {
					const qty = Utilities.getItemQuantity(item);
					return sum + (Number.isFinite(qty) ? qty : 0);
				}, 0);
				const updateData = Utilities.setItemQuantity({ _id: primary.id }, totalQuantity);
				if (foundry.utils.getProperty(primary, CONSTANTS.FLAGS.ITEM + ".canStack") === "no") {
					foundry.utils.setProperty(updateData, CONSTANTS.FLAGS.ITEM + ".canStack", "default");
				}
				itemsToUpdate.push(updateData);
				for (let i = 1; i < group.items.length; i++) {
					itemsToDelete.push(group.items[i].id);
				}
			}
		}

		if (itemsToUpdate.length || itemsToDelete.length) {
			if (this.actor.isOwner) {
				if (itemsToUpdate.length) await this.actor.updateEmbeddedDocuments("Item", itemsToUpdate);
				if (itemsToDelete.length) await this.actor.deleteEmbeddedDocuments("Item", itemsToDelete);
			} else {
				await ItemPileSocket.executeAsGM(ItemPileSocket.HANDLERS.COMMIT_DOCUMENT_CHANGES, Utilities.getUuid(this.actor), {
					itemsToUpdate,
					itemsToDelete,
					itemsToCreate: []
				});
			}
			this.allItems.set([]);
			this.populateItems();
			this.refreshItems();
			Helpers.custom_notify(game.i18n.localize("ITEM-PILES.Notifications.ConsolidateSuccess"));
		} else {
			Helpers.custom_notify(game.i18n.localize("ITEM-PILES.Notifications.ConsolidateNoDuplicates"));
		}
	}

	async depositCurrency() {
		const result = await DropCurrencyDialog.show(this.recipient, this.actor, {
			localization: "DepositCurrencies",
			currencies: PileUtilities.getCurrencyDialogEntries(this.recipient, this.actor)
		});
		return this._addCurrency(result, this.recipient, this.actor);
	}

	async withdrawCurrency() {
		const result = await DropCurrencyDialog.show(this.actor, this.recipient, {
			localization: "WithdrawCurrencies",
			currencies: PileUtilities.getCurrencyDialogEntries(this.actor, this.recipient)
		});
		return this._addCurrency(result, this.actor, this.recipient);
	}

	async addCurrency(recipient = false) {
		const source = recipient || this.actor;
		const target = recipient ? this.actor : false;
		const result = await DropCurrencyDialog.show(source, target, {
			localization: !target ? "EditCurrencies" : false,
			unlimitedCurrencies: !target && game.user.isGM,
			currencies: PileUtilities.getCurrencyDialogEntries(source, target, { edit: !target }),
			existingCurrencies: PileUtilities.getActorCurrencies(source, { includeHolders: true }),
			getUpdates: !target
		});
		return this._addCurrency(result, source, target);
	}

	async _addCurrency(currencies, source, target = false) {

		if (!currencies) return;

		if (!target) {

			if (!game.user.isGM) return;

			const sourceCurrencies = PileUtilities.getActorCurrencies(source, { getAll: true });
			const attributeEntries = Object.entries(currencies.attributes ?? {})
				.map(([path, quantity]) => {
					const currency = sourceCurrencies.find(currency => currency.type === "attribute" && currency.path === path);
					return currency && { abbreviation: currency.abbreviation, quantity };
				})
				.filter(Boolean);
			const amounts = attributeEntries.concat(currencies.items)
				.map(currency => `${currency.quantity}${currency.abbreviation.replace("{#}", "").trim()}`)
				.join(" ");
			if (amounts) {
				await game.itempiles.API.updateCurrencies(source, amounts, { interactionId: this.interactionId })
			}

		} else {

			for (const path of Object.keys(currencies.attributes ?? {})) {
				if (PileUtilities.canReceiveCurrency(target, path, { allowCreate: game.user.isGM, user: game.user })) continue;
				Helpers.custom_warning(PileUtilities.getNothingToHoldMessage(target, path), true);
				return;
			}

			const currencyString = PileUtilities.getStringFromCurrencyAmounts(source, currencies);
			if (currencyString) {
				await game.itempiles.API.transferCurrencies(source, target, currencyString, {
					exact: true, interactionId: this.interactionId
				});
			}
		}

	}

	takeAll() {
		game.itempiles.API.transferEverything(
			this.actor,
			this.recipient,
			{ interactionId: this.interactionId }
		);
	}

	splitAll() {
		return game.itempiles.API.splitItemPileContents(this.actor, { instigator: this.recipient });
	}

	closeContainer() {
		if (!InterfaceTracker.isOpened(this.application.id)) {
			return game.itempiles.API.closeItemPile(this.actor, this.recipient);
		}
	}

	subscribeTo(target, callback) {
		this.subscriptions.push(target.subscribe(callback));
	}

	unsubscribe() {
		this.subscriptions.forEach(unsubscribe => unsubscribe());
		this.subscriptions = [];
	}

	onDestroy() {
		this.unsubscribe();
		__STORES__.delete(this.uuid);
	}
}
